/* eslint-disable no-console */

import { IContent, MatrixClient, MsgType } from 'matrix-js-sdk';
import to from 'await-to-js';
import {
  IThumbnailContent,
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_IMAGE_ANIMATED_PROPERTY_NAME,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';
import {
  getImageFileUrl,
  getThumbnail,
  getThumbnailDimensions,
  getVideoFileUrl,
  loadImageElement,
  loadVideoElement,
} from '../../utils/dom';
import { encryptFile, getImageInfo, getThumbnailContent, getVideoInfo } from '../../utils/matrix';
import { TUploadItem } from '../../state/room/roomInputDrafts';
import { encodeBlurHash } from '../../utils/blurHash';
import { scaleYDimension } from '../../utils/common';
import { getFileName } from '../../utils/fileName';
import { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';
import { inspectAnimatedImageFile } from '../../utils/media/animatedImage';
import {
  ANIMATED_THUMBNAIL_WAIT_EXTENSION_MS,
  ANIMATED_THUMBNAIL_WAIT_GRACE_MS,
  decideAnimatedThumbnailOutcome,
  isAnimatedThumbnailPrepFinal,
  isRunningAnimatedThumbnailPrep,
} from '../../utils/media/animatedThumbnailPolicy';
import { AnimatedImageInspection, AnimatedThumbnailPrepResult } from '../../utils/media/animatedThumbnailTypes';

const IMAGE_SIZE_THRESHOLD_THUMBNAIL = 32768; // 32KB
const IMAGE_THUMBNAIL_MIN_REDUCTION_SIZE = 65536; // 64KB
const IMAGE_THUMBNAIL_MIN_REDUCTION_PERCENT = 0.1; // 10%
const ALWAYS_INCLUDE_THUMBNAIL_MIME_TYPES = new Set([
  'image/avif',
  'image/webp',
  'image/svg+xml',
]);

const getElementThumbnailDimensions = (width: number, height: number): [number, number] => {
  const MAX_WIDTH = 800;
  const MAX_HEIGHT = 600;
  let targetWidth = width;
  let targetHeight = height;
  if (targetHeight > MAX_HEIGHT) {
    targetWidth = Math.floor(targetWidth * (MAX_HEIGHT / targetHeight));
    targetHeight = MAX_HEIGHT;
  }
  if (targetWidth > MAX_WIDTH) {
    targetHeight = Math.floor(targetHeight * (MAX_WIDTH / targetWidth));
    targetWidth = MAX_WIDTH;
  }
  return [targetWidth, targetHeight];
};

const getImageThumbnailMimeType = (mimeType: string): string =>
  mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';

const uploadThumbnailContent = async (
  mx: MatrixClient,
  thumbnail: Blob,
  dimensions: [number, number],
  encrypt: boolean
): Promise<IThumbnailContent> => {
  const encThumbData = encrypt ? await encryptFile(thumbnail) : undefined;
  const thumbnailFile = encThumbData?.file ?? thumbnail;
  if (!thumbnailFile) throw new Error('Can not create thumbnail!');

  const data = await mx.uploadContent(thumbnailFile);
  const thumbMxc = data?.content_uri;
  if (!thumbMxc) throw new Error('Failed when uploading thumbnail!');
  const thumbnailContent = getThumbnailContent({
    thumbnail,
    encInfo: encThumbData?.encInfo,
    mxc: thumbMxc,
    width: dimensions[0],
    height: dimensions[1],
  });
  return thumbnailContent;
};

const generateThumbnailContent = async (
  mx: MatrixClient,
  img: HTMLImageElement | HTMLVideoElement,
  dimensions: [number, number],
  encrypt: boolean,
  thumbnailMimeType?: string
): Promise<IThumbnailContent> => {
  const thumbnail = await getThumbnail(img, ...dimensions, thumbnailMimeType);
  if (!thumbnail) throw new Error('Can not create thumbnail!');
  return uploadThumbnailContent(mx, thumbnail, dimensions, encrypt);
};

const shouldIncludeStaticThumbnail = (originalFile: File | Blob, thumbnail: Blob): boolean =>
  ALWAYS_INCLUDE_THUMBNAIL_MIME_TYPES.has(originalFile.type)
    ? true
    : (() => {
        if (originalFile.size <= IMAGE_SIZE_THRESHOLD_THUMBNAIL) return false;
        const sizeDifference = originalFile.size - thumbnail.size;
        return !(
          sizeDifference <= IMAGE_THUMBNAIL_MIN_REDUCTION_SIZE &&
          sizeDifference <= originalFile.size * IMAGE_THUMBNAIL_MIN_REDUCTION_PERCENT
        );
      })();

const waitForAnimatedThumbnailResult = async (
  item: TUploadItem,
  animatedThumbnailClient?: AnimatedThumbnailWorkerClient
): Promise<AnimatedThumbnailPrepResult> => {
  let current =
    animatedThumbnailClient?.getLatest(item.id) ?? item.animatedThumbnail;
  if (!isRunningAnimatedThumbnailPrep(current)) {
    return current;
  }

  const initial = current;
  const firstWait = await animatedThumbnailClient?.waitForResult(
    item.id,
    ANIMATED_THUMBNAIL_WAIT_GRACE_MS
  );
  current = firstWait ?? animatedThumbnailClient?.getLatest(item.id) ?? current;

  if (isAnimatedThumbnailPrepFinal(current)) {
    return current;
  }

  const progressed =
    (current.progress ?? -1) > (initial.progress ?? -1) ||
    (current.updatedAt ?? 0) > (initial.updatedAt ?? 0);
  if (!progressed) {
    return {
      ...current,
      status: 'failed',
      updatedAt: Date.now(),
      reason: 'Timed out waiting for animated thumbnail generation',
    };
  }

  const secondWait = await animatedThumbnailClient?.waitForResult(
    item.id,
    ANIMATED_THUMBNAIL_WAIT_EXTENSION_MS
  );
  current = secondWait ?? animatedThumbnailClient?.getLatest(item.id) ?? current;

  if (isAnimatedThumbnailPrepFinal(current)) {
    return current;
  }

  return {
    ...current,
    status: 'failed',
    updatedAt: Date.now(),
    reason: 'Timed out waiting for animated thumbnail generation',
  };
};

export const getImageMsgContent = async (
  mx: MatrixClient,
  item: TUploadItem,
  mxc: string,
  animatedThumbnailClient?: AnimatedThumbnailWorkerClient
): Promise<IContent> => {
  const { file, originalFile, encInfo, metadata } = item;
  const imageUrl = getImageFileUrl(originalFile);
  const [imgError, imgEl] = await to(loadImageElement(imageUrl));
  if (imgError) console.warn(imgError);

  const content: IContent = {
    msgtype: MsgType.Image,
    filename: getFileName(file),
    body: getFileName(file),
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  try {
    if (imgEl) {
      const blurHash = encodeBlurHash(
        imgEl,
        512,
        scaleYDimension(imgEl.width, 512, imgEl.height)
      );
      const thumbnailType = getImageThumbnailMimeType(originalFile.type);
      const thumbnailDimensions = getElementThumbnailDimensions(imgEl.width, imgEl.height);
      const inspection: AnimatedImageInspection =
        item.animatedImage ?? (await inspectAnimatedImageFile(originalFile));

      let thumbContent: IThumbnailContent | undefined;

      if (inspection.animated) {
        const animatedPrep = await waitForAnimatedThumbnailResult(item, animatedThumbnailClient);
        const decision = decideAnimatedThumbnailOutcome(inspection, animatedPrep);

        console.info('[animated-thumbnail]', {
          attempted: animatedPrep.attempted,
          decoder: animatedPrep.decoder,
          outcome: decision.kind,
          outputSize: animatedPrep.size,
          reason: decision.reason,
        });

        if (
          decision.kind === 'animated' &&
          animatedPrep.blob &&
          typeof animatedPrep.width === 'number' &&
          typeof animatedPrep.height === 'number'
        ) {
          const [uploadThumbError, uploadedThumbContent] = await to(
            uploadThumbnailContent(
              mx,
              animatedPrep.blob,
              [animatedPrep.width, animatedPrep.height],
              !!encInfo
            )
          );
          if (uploadThumbError) {
            console.warn(uploadThumbError);
          } else {
            thumbContent = uploadedThumbContent;
          }
        } else if (decision.kind === 'static') {
          const [thumbError, thumbBlob] = await to(
            getThumbnail(imgEl, ...thumbnailDimensions, thumbnailType)
          );
          if (thumbError) {
            console.warn(thumbError);
          } else if (thumbBlob) {
            const [uploadThumbError, uploadedThumbContent] = await to(
              uploadThumbnailContent(mx, thumbBlob, thumbnailDimensions, !!encInfo)
            );
            if (uploadThumbError) {
              console.warn(uploadThumbError);
            } else {
              thumbContent = uploadedThumbContent;
            }
          }
        }
      } else {
        const [thumbError, thumbBlob] = await to(
          getThumbnail(imgEl, ...thumbnailDimensions, thumbnailType)
        );

        if (thumbError) {
          console.warn(thumbError);
        } else if (thumbBlob && shouldIncludeStaticThumbnail(originalFile, thumbBlob)) {
          const [uploadThumbError, uploadedThumbContent] = await to(
            uploadThumbnailContent(mx, thumbBlob, thumbnailDimensions, !!encInfo)
          );
          if (uploadThumbError) {
            console.warn(uploadThumbError);
          } else {
            thumbContent = uploadedThumbContent;
          }
        }
      }

      content.info = {
        ...getImageInfo(imgEl, originalFile),
        [MATRIX_BLUR_HASH_PROPERTY_NAME]: blurHash,
        [MATRIX_IMAGE_ANIMATED_PROPERTY_NAME]: inspection.animated,
        ...thumbContent,
      };
    }
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
  if (encInfo) {
    content.file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.url = mxc;
  }
  return content;
};

export const getVideoMsgContent = async (
  mx: MatrixClient,
  item: TUploadItem,
  mxc: string
): Promise<IContent> => {
  const { file, originalFile, encInfo, metadata } = item;

  const [videoError, videoEl] = await to(loadVideoElement(getVideoFileUrl(originalFile)));
  if (videoError) console.warn(videoError);

  const content: IContent = {
    msgtype: MsgType.Video,
    filename: getFileName(file),
    body: getFileName(file),
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  if (videoEl) {
    const [thumbError, thumbContent] = await to(
      generateThumbnailContent(
        mx,
        videoEl,
        getThumbnailDimensions(videoEl.videoWidth, videoEl.videoHeight),
        !!encInfo
      )
    );
    if (thumbContent && thumbContent.thumbnail_info) {
      thumbContent.thumbnail_info[MATRIX_BLUR_HASH_PROPERTY_NAME] = encodeBlurHash(
        videoEl,
        512,
        scaleYDimension(videoEl.videoWidth, 512, videoEl.videoHeight)
      );
    }
    if (thumbError) console.warn(thumbError);
    content.info = {
      ...getVideoInfo(videoEl, file),
      ...thumbContent,
    };
  }
  if (encInfo) {
    content.file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.url = mxc;
  }
  return content;
};

export const getAudioMsgContent = (item: TUploadItem, mxc: string): IContent => {
  const { file, encInfo } = item;
  const content: IContent = {
    msgtype: MsgType.Audio,
    filename: getFileName(file),
    body: getFileName(file),
    info: {
      mimetype: file.type,
      size: file.size,
    },
  };
  if (encInfo) {
    content.file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.url = mxc;
  }
  return content;
};

export const getFileMsgContent = (item: TUploadItem, mxc: string): IContent => {
  const { file, encInfo } = item;
  const content: IContent = {
    msgtype: MsgType.File,
    body: getFileName(file),
    filename: getFileName(file),
    info: {
      mimetype: file.type,
      size: file.size,
    },
  };
  if (encInfo) {
    content.file = {
      ...encInfo,
      url: mxc,
    };
  } else {
    content.url = mxc;
  }
  return content;
};
