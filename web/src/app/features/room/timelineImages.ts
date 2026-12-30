import { TimelineItem } from '../../../backend/protocol.gen';
import {
  IEncryptedFile,
  IImageContent,
  MATRIX_SPOILER_PROPERTY_NAME,
} from '../../../types/matrix/common';
import type { StartDownloadParams } from '../../hooks/useMediaDownload';
import { mediaStableId } from '../../utils/downloadName';
import { plainBodyOf } from '../../utils/room';

/** A picture of the timeline, as the viewer shows it. */
export type TimelineImage = {
  eventId: string;
  alt: string;
  filename?: string;
  url: string;
  size?: number;
  width?: number;
  height?: number;
  sentAt: number;
  mimeType?: string;
  encInfo?: IEncryptedFile;
  thumbnailUrl?: string;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  thumbnailMimeType?: string;
  thumbnailSize?: number;
  thumbnailEncInfo?: IEncryptedFile;
  markedAsSpoiler: boolean;
  senderId: string;
};

/** The fields of what an event holds. */
export const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;
/** An encrypted file, which is one only with an address. */
const fileOf = (value: unknown): IEncryptedFile | undefined =>
  textOf(asObject(value).url) === undefined ? undefined : (value as IEncryptedFile);

/** The picture an item shows: an image message or a sticker, sent and not removed. */
export const timelineImageOf = (entry: TimelineItem): TimelineImage | undefined => {
  if (entry.kind !== 'event' || !entry.eventId) return undefined;
  const { body } = entry;
  let content: IImageContent;
  if (body.t === 'sticker') {
    content = asObject(body.content) as IImageContent;
  } else if (body.t === 'message' && body.eventType === 'm.room.message') {
    content = asObject(body.content) as IImageContent;
    if (content.msgtype !== 'm.image') return undefined;
  } else {
    return undefined;
  }

  const encInfo = fileOf(content.file);
  const mediaUrl = encInfo?.url ?? content.url;
  if (typeof mediaUrl !== 'string') return undefined;
  const info = asObject(content.info);
  const thumbnailInfo = asObject(info.thumbnail_info);

  const said = plainBodyOf({ ...content });

  return {
    eventId: entry.eventId,
    alt: said?.trim() ? said : 'Image',
    filename: textOf(content.filename),
    url: mediaUrl,
    size: numberOf(info.size),
    width: numberOf(info.w),
    height: numberOf(info.h),
    sentAt: entry.ts,
    mimeType: textOf(info.mimetype),
    encInfo,
    thumbnailUrl: textOf(info.thumbnail_url),
    thumbnailWidth: numberOf(thumbnailInfo.w),
    thumbnailHeight: numberOf(thumbnailInfo.h),
    thumbnailMimeType: textOf(thumbnailInfo.mimetype),
    thumbnailSize: numberOf(thumbnailInfo.size),
    thumbnailEncInfo: fileOf(info.thumbnail_file),
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
    senderId: entry.sender,
  };
};

const NO_ONE: ReadonlySet<string> = new Set();

/**
 * The pictures among the items, oldest first: the viewer's gallery. Pictures
 * from ignored users are left out.
 */
export const timelineImages = (
  items: ReadonlyArray<TimelineItem>,
  ignoredUsers: ReadonlySet<string> = NO_ONE
): TimelineImage[] => {
  const images: TimelineImage[] = [];
  items.forEach((entry) => {
    const image = timelineImageOf(entry);
    if (image && !ignoredUsers.has(image.senderId)) images.push(image);
  });
  return images;
};

/**
 * Whether the gallery of these items holds the picture: false once it was
 * removed, or its sender ignored.
 */
export const galleryHolds = (
  items: ReadonlyArray<TimelineItem>,
  ignoredUsers: ReadonlySet<string>,
  eventId: string
): boolean => {
  const entry = items.find((item) => item.kind === 'event' && item.eventId === eventId);
  const image = entry ? timelineImageOf(entry) : undefined;
  return !!image && !ignoredUsers.has(image.senderId);
};

/**
 * Thumbnail dimensions to request for a gallery strip candidate.
 *
 * - Explicit thumbnails (`thumbnail_url` / `thumbnail_file`) are fetched as
 *   `Format::File` (no resize params), matching `ImageContent` so the timeline,
 *   the in-memory media cache and the pre-fetch store share the exact entry.
 * - Plain originals without an explicit thumbnail ask for `192x192 scale`,
 *   which hits the pre-fetch's `600x800 scale` thumbnail.
 * - Encrypted originals without an explicit thumbnail ask for `192x192 scale`
 *   when the host makes thumbnails locally (falling back to the file if none
 *   was made), else `Format::File`.
 */
export const galleryThumbnailSize = (
  explicitThumbnail: boolean,
  encrypted: boolean,
  thumbnailsMadeHere: boolean
): { width: number; height: number; resizeMethod: 'scale' } | undefined => {
  if (explicitThumbnail) return undefined;
  if (!encrypted || thumbnailsMadeHere) {
    return { width: 192, height: 192, resizeMethod: 'scale' };
  }
  return undefined;
};

/**
 * What the viewer's Download saves of a picture: the file that was sent, not
 * what the viewer shows (a thumbnail, or a JPEG made from a HEIC picture).
 * `src` is the address of that file.
 */
export const downloadOf = (image: TimelineImage, src: string): StartDownloadParams => ({
  src,
  encInfo: image.encInfo,
  mimeType: image.mimeType,
  filename: image.filename,
  body: image.alt,
  stableId: mediaStableId(image.encInfo, image.url),
  nameUrl: image.url,
  kind: 'image',
  size: image.size,
});
