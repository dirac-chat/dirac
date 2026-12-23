import { sniffImageFormat } from './compression/classifyImage';
import { inspectAnimatedImageBytes } from './animatedImage';
import { loadPictureWithin } from './loadPictureWithin';
import { MediaTooLargeError } from './mediaTooLarge';

const BINARY = 'application/octet-stream';
const MAX_RASTER_SIDE = 4096;
/**
 * The most pixels a received picture may have to be decoded in the page:
 * each takes four bytes of memory.
 */
export const RECEIVED_MAX_PIXELS = 128_000_000;

const rasterTypes: Partial<Record<ReturnType<typeof sniffImageFormat>, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
};

/**
 * Pictures some browsers show and others do not. Each is a container of
 * pixels like those above; the browser says whether it can read it.
 */
const FTYP_PICTURES = new Set([
  'heic',
  'heix',
  'heif',
  'heim',
  'heis',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
]);
const startsWith = (bytes: Uint8Array, start: number[]) =>
  bytes.length >= start.length && start.every((value, index) => bytes[index] === value);
const lessCommonType = (header: Uint8Array): string | undefined => {
  if (startsWith(header, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (
    startsWith(header, [0xff, 0x0a]) ||
    startsWith(header, [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20])
  ) {
    return 'image/jxl';
  }
  const brand = String.fromCharCode(...header.subarray(4, 12));
  return brand.startsWith('ftyp') && FTYP_PICTURES.has(brand.slice(4)) ? 'image/heic' : undefined;
};

/**
 * A received file whose bytes are of no kind of picture Dirac shows, whatever
 * type it came with: an SVG or another document, say. It is offered as a
 * file to download.
 */
export class NotAPictureError extends Error {
  constructor() {
    super('Not a picture that can be shown');
    this.name = 'NotAPictureError';
  }
}

const mediaTypes = new Set([
  'application/ogg',
  'audio/aac',
  'audio/flac',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/vnd.wave',
  'audio/wav',
  'audio/wave',
  'audio/webm',
  'audio/x-flac',
  'audio/x-m4a',
  'audio/x-wav',
  'video/mp4',
  'video/3gpp',
  'video/mpeg',
  'video/ogg',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
]);

const baseType = (type: string): string => type.split(';')[0].trim().toLowerCase();

export const receivedBlobType = (type: string, action: 'download' | 'playback'): string => {
  const mime = baseType(type);
  return action === 'playback' && mediaTypes.has(mime) ? mime : BINARY;
};

export const receivedBlob = (blob: Blob, action: 'download' | 'playback'): Blob => {
  const type = receivedBlobType(blob.type, action);
  return blob.type === type ? blob : blob.slice(0, blob.size, type);
};

// Remote image URLs can remain ordinary image requests. An app-origin URL
// would also be usable as an app document from the browser's image menu.
export const isAppMediaUrl = (src: string): boolean => {
  const page = new URL(window.location.href);
  try {
    const url = new URL(src, page);
    return url.protocol === 'blob:' || (url.protocol === page.protocol && url.host === page.host);
  } catch {
    return false;
  }
};

export const rasterImageType = (header: Uint8Array): string | undefined =>
  rasterTypes[sniffImageFormat(header)] ?? inspectAnimatedImageBytes(header).mimeType;

/**
 * The type of picture the first bytes of a file say it is, if any. Text is
 * none, whatever follows: the containers named by their fifth to eighth byte
 * (AVIF, HEIC) start with the size of a small box, so with zeros.
 */
export const pictureType = (header: Uint8Array): string | undefined => {
  const type = rasterImageType(header) ?? lessCommonType(header);
  const boxed = type === 'image/avif' || type === 'image/heic';
  return boxed && (header[0] !== 0 || header[1] !== 0) ? undefined : type;
};

/** How many of a file's first bytes tell what it is. */
const HEADER_BYTES = 512;

/**
 * `blob`, received from elsewhere, under the type its bytes say it has.
 * Everything that decodes a received picture goes through this first: a
 * browser goes by the type to choose how it reads a file, and only a picture
 * made of pixels may be read here. Rejects with {@link NotAPictureError}
 * when it is none.
 */
export const asPicture = async (blob: Blob): Promise<Blob> => {
  const type = pictureType(new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer()));
  if (!type) throw new NotAPictureError();
  return blob.type === type ? blob : blob.slice(0, blob.size, type);
};

// Keep the source in a detached image. Only the canvas output can become the
// DOM image's source or leave it via a menu.
async function rasterize(blob: Blob): Promise<Blob> {
  const image = new Image();
  const url = URL.createObjectURL(blob);
  const canvas = document.createElement('canvas');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      loadPictureWithin(image, url, RECEIVED_MAX_PIXELS).then(() => image.decode()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Image decode timed out')), 10_000);
      }),
    ]);
    const scale = Math.min(1, MAX_RASTER_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image canvas unavailable');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error('Image encoding failed'))),
        'image/png'
      );
    });
  } finally {
    clearTimeout(timer);
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** The types every browser Dirac runs in shows as they are. */
const RASTER_TYPES = new Set(Object.values(rasterTypes));

/**
 * Refuses a picture too large to be decoded, from the size its file states.
 * One that does not load at all is left to the view that decodes it.
 */
const refuseTooLarge = async (picture: Blob): Promise<void> => {
  if (typeof Image === 'undefined') return;
  const image = new Image();
  const url = URL.createObjectURL(picture);
  try {
    await loadPictureWithin(image, url, RECEIVED_MAX_PIXELS);
  } catch (error) {
    if (error instanceof MediaTooLargeError) throw error;
  } finally {
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
};

/**
 * `blob` as a picture the page can show. Rejects as {@link asPicture} does,
 * and with {@link MediaTooLargeError} when it has more than
 * {@link RECEIVED_MAX_PIXELS}.
 */
export async function receivedImage(blob: Blob): Promise<Blob> {
  const picture = await asPicture(blob);
  if (!RASTER_TYPES.has(picture.type)) return rasterize(picture);
  await refuseTooLarge(picture);
  return picture;
}
