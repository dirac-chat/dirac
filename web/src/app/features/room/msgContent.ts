import {
  MATRIX_BLUR_HASH_PROPERTY_NAME,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';
import type { TUploadItem } from '../../state/room/roomInputDrafts';
import { encodeBlurHash } from '../../utils/blurHash';
import {
  getImageFileUrl,
  getThumbnail,
  getThumbnailDimensions,
  getVideoFileUrl,
  loadImageElement,
  loadVideoElement,
} from '../../utils/dom';
import { getFileName } from '../../utils/fileName';
import { getImageInfo, getVideoInfo } from '../../utils/matrix';
import {
  inspectAnimatedImageFile,
  shouldAttemptAnimatedThumbnailPreparation,
} from '../../utils/media/animatedImage';
import {
  ANIMATED_THUMBNAIL_MIME_TYPE,
  ANIMATED_THUMBNAIL_WAIT_EXTENSION_MS,
  ANIMATED_THUMBNAIL_WAIT_GRACE_MS,
  decideAnimatedThumbnailOutcome,
  isAnimatedThumbnailPrepFinal,
} from '../../utils/media/animatedThumbnailPolicy';
import type {
  AnimatedImageInspection,
  AnimatedThumbnailPrepResult,
} from '../../utils/media/animatedThumbnailTypes';
import type { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';

type Content = Record<string, unknown>;
type Thumbnail = { blob: Blob; mimeType: string; width: number; height: number };

/**
 * A file ready to be sent: what its message says, but for its address, which
 * the backend adds, and its small picture.
 */
export type PreparedAttachment = { content: Content; thumbnail?: Thumbnail };

const KIB = 1024;
/** Within this, a picture is small enough to be its own thumbnail. */
const SMALL_PICTURE_BYTES = 32 * KIB;
const WORTH_BYTES = 64 * KIB;
const WORTH_SHARE = 0.1;
const PICTURE_THUMBNAIL = { width: 800, height: 600 };
/** Formats that not every app can show: these always go with a thumbnail in one that it can. */
const RARE_FORMATS = ['image/avif', 'image/webp', 'image/svg+xml'];

/** What could not be read is left out: it never stops the sending. */
const orNothing = async <T>(work: () => T | Promise<T>): Promise<T | undefined> => {
  try {
    return await work();
  } catch (error) {
    console.warn('[prepareAttachment] A detail of the file could not be read:', error);
    return undefined;
  }
};

/** Loads a file as an element for as long as `read` takes. */
const withElement = <E, T>(
  url: string,
  load: (url: string) => Promise<E>,
  read: (element: E) => T | Promise<T>
): Promise<T | undefined> =>
  orNothing(async () => {
    try {
      return await read(await load(url));
    } finally {
      URL.revokeObjectURL(url);
    }
  });

/** The size of a picture's thumbnail: within the most a thumbnail has, and no larger than itself. */
export const pictureThumbnailSize = (width: number, height: number): [number, number] => {
  const share = Math.min(1, PICTURE_THUMBNAIL.width / width, PICTURE_THUMBNAIL.height / height);
  return [Math.max(1, Math.round(width * share)), Math.max(1, Math.round(height * share))];
};

/** Whether a still thumbnail is worth sending along with its picture. */
export const thumbnailIsWorthIt = (file: Pick<Blob, 'type' | 'size'>, size: number): boolean => {
  if (RARE_FORMATS.includes(file.type)) return true;
  if (file.size <= SMALL_PICTURE_BYTES) return false;
  const saved = file.size - size;
  return saved > WORTH_BYTES || saved > file.size * WORTH_SHARE;
};

const drawStill = async (image: HTMLImageElement, type: string): Promise<Thumbnail | undefined> => {
  const [width, height] = pictureThumbnailSize(image.naturalWidth, image.naturalHeight);
  const mimeType = type === 'image/jpeg' ? type : 'image/png';
  const blob = await orNothing(() => getThumbnail(image, width, height, mimeType));
  return blob && { blob, mimeType, width, height };
};

/** Whether the small moving picture got any further between two looks at it. */
const gotOn = (before?: AnimatedThumbnailPrepResult, now?: AnimatedThumbnailPrepResult): boolean =>
  !!now &&
  (now.status !== before?.status ||
    now.progress !== before.progress ||
    now.updatedAt !== before.updatedAt);

/**
 * The small moving picture of an item, waited for while it is being made, but
 * not for longer than people wait for a message.
 */
export const awaitMovingThumbnail = async (
  { id, file, animatedThumbnail }: Pick<TUploadItem, 'id' | 'file' | 'animatedThumbnail'>,
  client: AnimatedThumbnailWorkerClient | undefined
): Promise<AnimatedThumbnailPrepResult> => {
  const made = client?.getLatest(id) ?? animatedThumbnail;
  const isMade = made.status !== 'idle' && isAnimatedThumbnailPrepFinal(made);
  if (!client) return isMade ? made : { status: 'failed', reason: 'nothing makes it' };
  if (!client.has(id)) {
    if (isMade) return made;
    // Sent before the board had looked at it.
    client.start(id, file);
  }
  const before = client.getLatest(id);
  const result = await client.waitForResult(id, ANIMATED_THUMBNAIL_WAIT_GRACE_MS);
  if (result) return result;
  if (gotOn(before, client.getLatest(id))) {
    const late = await client.waitForResult(id, ANIMATED_THUMBNAIL_WAIT_EXTENSION_MS);
    if (late) return late;
  }
  client.cancel(id);
  return { status: 'failed', reason: 'it took too long' };
};

/** The thumbnail of a picture that moves, when it is to have one. */
const movingThumbnail = async (
  item: TUploadItem,
  inspection: AnimatedImageInspection,
  image: HTMLImageElement,
  client: AnimatedThumbnailWorkerClient | undefined
): Promise<Thumbnail | undefined> => {
  const small: AnimatedThumbnailPrepResult = shouldAttemptAnimatedThumbnailPreparation(inspection)
    ? await awaitMovingThumbnail(item, client)
    : { status: 'idle' };
  const { kind } = decideAnimatedThumbnailOutcome(inspection, small);
  if (kind === 'none') return undefined;
  const { blob, width, height, mimeType = ANIMATED_THUMBNAIL_MIME_TYPE } = small;
  if (kind === 'animated' && blob && width && height) return { blob, width, height, mimeType };
  return drawStill(image, item.file.type);
};

type FileFields = { filename: string; body: string };
type Prepare = (
  item: TUploadItem,
  fields: FileFields,
  client?: AnimatedThumbnailWorkerClient
) => Promise<PreparedAttachment>;

const plainInfo = ({ type, size }: Blob): Content => ({ mimetype: type, size });

const preparePicture: Prepare = async (item, fields, client) => {
  const { file, metadata } = item;
  const content: Content = {
    msgtype: 'm.image',
    ...fields,
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  const read = await withElement(getImageFileUrl(file), loadImageElement, async (image) => {
    const inspection =
      item.animatedImage ?? (await orNothing(() => inspectAnimatedImageFile(file)));
    const blurHash = await orNothing(() => encodeBlurHash(image));
    const info: Content = {
      ...getImageInfo(image, file),
      ...(blurHash && { [MATRIX_BLUR_HASH_PROPERTY_NAME]: blurHash }),
      is_animated: !!inspection?.animated,
    };
    if (inspection?.animated) {
      const thumbnail = await orNothing(() => movingThumbnail(item, inspection, image, client));
      return { info, thumbnail };
    }
    const still = await drawStill(image, file.type);
    const isWorthIt = !!still && thumbnailIsWorthIt(file, still.blob.size);
    return { info, thumbnail: isWorthIt ? still : undefined };
  });
  if (!read) return { content };
  return { content: { ...content, info: read.info }, thumbnail: read.thumbnail };
};

const prepareFilm: Prepare = async ({ file, metadata }, fields) => {
  const content: Content = {
    msgtype: 'm.video',
    ...fields,
    [MATRIX_SPOILER_PROPERTY_NAME]: metadata.markedAsSpoiler,
  };
  const read = await withElement(getVideoFileUrl(file), loadVideoElement, async (video) => {
    const info: Content = { ...plainInfo(file), ...getVideoInfo(video, file) };
    const [width, height] = getThumbnailDimensions(video.videoWidth, video.videoHeight);
    const blob = await orNothing(() => getThumbnail(video, width, height));
    if (!blob) return { info };
    const blurHash = await withElement(getImageFileUrl(blob), loadImageElement, encodeBlurHash);
    if (blurHash) info.thumbnail_info = { [MATRIX_BLUR_HASH_PROPERTY_NAME]: blurHash };
    return { info, thumbnail: { blob, mimeType: blob.type, width, height } };
  });
  return {
    content: { ...content, info: read?.info ?? plainInfo(file) },
    thumbnail: read?.thumbnail,
  };
};

const prepareAs =
  (msgtype: 'm.audio' | 'm.file'): Prepare =>
  async ({ file }, fields) => ({ content: { msgtype, ...fields, info: plainInfo(file) } });

const prepareFor = (type: string): Prepare => {
  if (type.startsWith('image')) return preparePicture;
  if (type.startsWith('video')) return prepareFilm;
  return prepareAs(type.startsWith('audio') ? 'm.audio' : 'm.file');
};

/** Reads what the message of a file says of it, and makes its thumbnail. */
export const prepareAttachment = (
  item: TUploadItem,
  client?: AnimatedThumbnailWorkerClient
): Promise<PreparedAttachment> => {
  const name = getFileName(item.file);
  return prepareFor(item.file.type)(item, { filename: name, body: name }, client);
};
