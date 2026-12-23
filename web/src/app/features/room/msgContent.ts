/* eslint-disable no-console */

import {
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';

const to = <T>(promise: Promise<T>): Promise<[unknown, undefined] | [null, T]> =>
  promise.then(
    (data): [null, T] => [null, data],
    (err): [unknown, undefined] => [err, undefined]
  );
import {
  getImageFileUrl,
  getThumbnail,
  getThumbnailDimensions,
  getVideoFileUrl,
  loadImageElement,
  loadVideoElement,
} from '../../utils/dom';
import { getImageInfo, getVideoInfo } from '../../utils/matrix';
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
import {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../../utils/media/animatedThumbnailTypes';

const IMAGE_SIZE_THRESHOLD_THUMBNAIL = 32768; // 32KB
const IMAGE_THUMBNAIL_MIN_REDUCTION_SIZE = 65536; // 64KB
const IMAGE_THUMBNAIL_MIN_REDUCTION_PERCENT = 0.1; // 10%
const ALWAYS_INCLUDE_THUMBNAIL_MIME_TYPES = new Set(['image/avif', 'image/webp', 'image/svg+xml']);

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

/** The content of a message, as it is sent. */
export type MsgContent = Record<string, unknown>;

const MsgType = {
  Image: 'm.image',
  Video: 'm.video',
  Audio: 'm.audio',
  File: 'm.file',
} as const;

/** A thumbnail the page made, for the backend to upload with its file. */
export type PreparedThumbnail = {
  blob: Blob;
  mimeType: string;
  width: number;
  height: number;
};

/**
 * What the page knows of a file it hands to the backend: the event's content
 * without the file's address (the backend adds it, and in an encrypted room
 * encrypts the file), and a thumbnail to go with it.
 */
export type PreparedAttachment = {
  content: MsgContent;
  thumbnail?: PreparedThumbnail;
};

const thumbnailOf = (
  blob: Blob,
  [width, height]: [number, number],
  mimeType?: string
): PreparedThumbnail => ({ blob, mimeType: mimeType || blob.type || 'image/png', width, height });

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
  let current = animatedThumbnailClient?.getLatest(item.id) ?? item.animatedThumbnail;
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
  item: TUploadItem,
  animatedThumbnailClient?: AnimatedThumbnailWorkerClient
): Promise<PreparedAttachment> => {
  const { file, originalFile, metadata } = item;
  const imageUrl = getImageFileUrl(originalFile);
  const [imgError, imgEl] = await to(loadImageElement(imageUrl));
  if (imgError) console.warn(imgError);

  const content: MsgContent = {
    msgtype: MsgType.Image,
    filename: getFileName(file),
    body: getFileName(file),
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  let thumbnail: PreparedThumbnail | undefined;
  try {
    if (imgEl) {
      const blurHash = encodeBlurHash(imgEl, 512, scaleYDimension(imgEl.width, 512, imgEl.height));
      const thumbnailType = getImageThumbnailMimeType(originalFile.type);
      const thumbnailDimensions = getElementThumbnailDimensions(imgEl.width, imgEl.height);
      const inspection: AnimatedImageInspection =
        item.animatedImage ?? (await inspectAnimatedImageFile(originalFile));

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
          thumbnail = thumbnailOf(animatedPrep.blob, [animatedPrep.width, animatedPrep.height]);
        } else if (decision.kind === 'static') {
          const [thumbError, thumbBlob] = await to(
            getThumbnail(imgEl, ...thumbnailDimensions, thumbnailType)
          );
          if (thumbError) console.warn(thumbError);
          else if (thumbBlob)
            thumbnail = thumbnailOf(thumbBlob, thumbnailDimensions, thumbnailType);
        }
      } else {
        const [thumbError, thumbBlob] = await to(
          getThumbnail(imgEl, ...thumbnailDimensions, thumbnailType)
        );
        if (thumbError) {
          console.warn(thumbError);
        } else if (thumbBlob && shouldIncludeStaticThumbnail(originalFile, thumbBlob)) {
          thumbnail = thumbnailOf(thumbBlob, thumbnailDimensions, thumbnailType);
        }
      }

      content.info = {
        ...getImageInfo(imgEl, originalFile),
        [MATRIX_BLUR_HASH_PROPERTY_NAME]: blurHash,
        is_animated: inspection.animated,
      };
    }
  } finally {
    URL.revokeObjectURL(imageUrl);
  }
  return { content, thumbnail };
};

export const getVideoMsgContent = async (item: TUploadItem): Promise<PreparedAttachment> => {
  const { file, originalFile, metadata } = item;

  const [videoError, videoEl] = await to(loadVideoElement(getVideoFileUrl(originalFile)));
  if (videoError) console.warn(videoError);

  const content: MsgContent = {
    msgtype: MsgType.Video,
    filename: getFileName(file),
    body: getFileName(file),
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  let thumbnail: PreparedThumbnail | undefined;
  if (videoEl) {
    const dimensions = getThumbnailDimensions(videoEl.videoWidth, videoEl.videoHeight);
    const [thumbError, thumbBlob] = await to(getThumbnail(videoEl, ...dimensions));
    if (thumbError) console.warn(thumbError);
    content.info = getVideoInfo(videoEl, file);
    if (thumbBlob) {
      thumbnail = thumbnailOf(thumbBlob, dimensions);
      // Of the thumbnail: the video itself may draw nothing outside the page.
      const thumbUrl = URL.createObjectURL(thumbBlob);
      const [pictureError, picture] = await to(loadImageElement(thumbUrl));
      URL.revokeObjectURL(thumbUrl);
      if (pictureError) console.warn(pictureError);
      // The backend fills in the rest of the thumbnail's details.
      content.info = {
        ...(content.info as MsgContent),
        thumbnail_info: {
          [MATRIX_BLUR_HASH_PROPERTY_NAME]:
            picture &&
            encodeBlurHash(
              picture,
              512,
              scaleYDimension(videoEl.videoWidth, 512, videoEl.videoHeight)
            ),
        },
      };
    }
  }
  return { content, thumbnail };
};

export const getAudioMsgContent = (item: TUploadItem): PreparedAttachment => {
  const { file } = item;
  return {
    content: {
      msgtype: MsgType.Audio,
      filename: getFileName(file),
      body: getFileName(file),
      info: {
        mimetype: file.type,
        size: file.size,
      },
    },
  };
};

export const getFileMsgContent = (item: TUploadItem): PreparedAttachment => {
  const { file } = item;
  return {
    content: {
      msgtype: MsgType.File,
      body: getFileName(file),
      filename: getFileName(file),
      info: {
        mimetype: file.type,
        size: file.size,
      },
    },
  };
};

/** Prepares a staged file for the backend, by its media type. */
export const prepareAttachment = (
  item: TUploadItem,
  animatedThumbnailClient?: AnimatedThumbnailWorkerClient
): Promise<PreparedAttachment> => {
  const { type } = item.file;
  if (type.startsWith('image')) return getImageMsgContent(item, animatedThumbnailClient);
  if (type.startsWith('video')) return getVideoMsgContent(item);
  if (type.startsWith('audio')) return Promise.resolve(getAudioMsgContent(item));
  return Promise.resolve(getFileMsgContent(item));
};
