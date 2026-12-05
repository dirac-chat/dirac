import { sniffImageFormat } from './compression/classifyImage';
import { inspectAnimatedImageBytes } from './animatedImage';

const BINARY = 'application/octet-stream';
const SVG = 'image/svg+xml';
const MAX_RASTER_SIDE = 4096;

const rasterTypes: Partial<Record<ReturnType<typeof sniffImageFormat>, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
  webp: 'image/webp',
};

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

// Keep the source in a detached image so SVG is parsed in image mode. Only
// the canvas output can become the DOM image's source or leave it via a menu.
async function rasterize(blob: Blob, type: string): Promise<Blob> {
  const image = new Image();
  const url = URL.createObjectURL(blob.slice(0, blob.size, type));
  const canvas = document.createElement('canvas');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    image.src = url;
    await Promise.race([
      image.decode(),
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

export async function receivedImage(blob: Blob, declaredType = ''): Promise<Blob> {
  const header = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
  const raster = rasterImageType(header);
  if (raster) return blob.type === raster ? blob : blob.slice(0, blob.size, raster);
  const isSvg =
    baseType(blob.type) === SVG ||
    baseType(declaredType) === SVG ||
    /<svg[\s/>]/i.test(new TextDecoder().decode(header));
  return rasterize(blob, isSvg ? SVG : blob.type);
}
