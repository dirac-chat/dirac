// Main-thread front door to HEIC/HEIF decoding. The heavy libheif wasm work
// runs in a worker (see HeicDecoderWorkerClient); here we only turn the returned
// RGBA pixels into the shapes callers need: an ImageBitmap for the compression
// pipeline (send path) or a displayable JPEG blob for the timeline (receive
// path).

import { getHeicDecoderClient } from '../../../workers/HeicDecoderWorkerClient';

const ascii = (bytes: Uint8Array, start: number, length: number): string => {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[start + i]);
  return out;
};

// ISOBMFF `ftyp` brands that indicate a HEIC/HEIF still image. `mif1` is the
// generic HEIF brand; `avif`/`avis` are deliberately excluded (browsers decode
// AVIF natively).
const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'heif',
  'mif1',
  'heim',
  'heis',
  'hevc',
  'hevx',
  'msf1',
]);

export const isHeicBytes = (bytes: Uint8Array): boolean => {
  if (bytes.length < 12) return false;
  if (ascii(bytes, 4, 4) !== 'ftyp') return false;
  const majorBrand = ascii(bytes, 8, 4);
  // AVIF shares the ISOBMFF container and lists `mif1` among its compatible
  // brands, but the webview decodes AVIF natively — never treat it as HEIC.
  if (majorBrand === 'avif' || majorBrand === 'avis') return false;
  if (HEIC_BRANDS.has(majorBrand)) return true;
  // Fall back to scanning the compatible-brands list for a HEIC brand, since the
  // major brand is occasionally `mif1` with the real brand later in the box.
  const boxSize = Math.min(bytes.length, 64);
  for (let off = 16; off + 4 <= boxSize; off += 4) {
    const brand = ascii(bytes, off, 4);
    if (brand === 'avif' || brand === 'avis') return false;
    if (HEIC_BRANDS.has(brand)) return true;
  }
  return false;
};

export const isHeicMimeType = (mimeType?: string): boolean => {
  if (!mimeType) return false;
  const type = mimeType.split(';')[0].trim().toLowerCase();
  return type === 'image/heic' || type === 'image/heif' || type === 'image/heic-sequence' || type === 'image/heif-sequence';
};

// Cheap probe used at upload intake, where `File.type` has usually been
// clobbered to application/octet-stream: sniff the first bytes.
export const sniffIsHeicFile = async (file: Blob): Promise<boolean> => {
  const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
  return isHeicBytes(head);
};

const decodeToImageData = async (file: Blob): Promise<ImageData> => {
  const buffer = await file.arrayBuffer();
  const { width, height, rgba } = await getHeicDecoderClient().decode(buffer);
  return new ImageData(rgba, width, height);
};

// Decode a HEIC into an ImageBitmap the existing canvas compression path can
// consume exactly like a `createImageBitmap(file)` result.
export const decodeHeicToImageBitmap = async (file: Blob): Promise<ImageBitmap> => {
  const imageData = await decodeToImageData(file);
  return createImageBitmap(imageData);
};

const canvasToBlob = (canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error(`canvas.toBlob failed for ${type}`))),
      type,
      quality
    );
  });

// Decode a HEIC to a browser-displayable blob (JPEG) for inline rendering on the
// receive side, where the webview can't show image/heic itself. Full resolution
// is preserved; the caller owns the returned object URL.
export const decodeHeicToDisplayBlob = async (file: Blob): Promise<Blob> => {
  const imageData = await decodeToImageData(file);
  const canvas = document.createElement('canvas');
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to acquire 2D canvas context');
  ctx.putImageData(imageData, 0, 0);
  return canvasToBlob(canvas, 'image/jpeg', 0.92);
};

/**
 * A small JPEG of a HEIC for a preview: shrunk to fit a `maxSize` square in
 * the worker, so the page never holds the full-size pixels.
 */
export const decodeHeicPreview = async (file: Blob, maxSize: number): Promise<Blob> => {
  const buffer = await file.arrayBuffer();
  const { width, height, rgba } = await getHeicDecoderClient().decode(buffer, maxSize);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to acquire 2D canvas context');
  ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvasToBlob(canvas, 'image/jpeg', 0.85);
};

// Receive-side pass-through: given the raw bytes of an inbound media blob (and
// its declared mime), return a displayable JPEG blob if it is HEIC/HEIF, or the
// original blob untouched otherwise. Sniffs the bytes when the mime is missing
// or non-committal, since senders frequently mislabel HEIC.
export const maybeDecodeHeicForDisplay = async (
  blob: Blob,
  mimeType?: string
): Promise<Blob> => {
  // Trust a committal image mime; only sniff bytes when the label is missing or
  // generic (senders routinely ship HEIC as application/octet-stream).
  const type = mimeType?.split(';')[0].trim().toLowerCase();
  const shouldSniff = !type || type === 'application/octet-stream';
  const heic = isHeicMimeType(type) || (shouldSniff && (await sniffIsHeicFile(blob)));
  if (!heic) return blob;
  return decodeHeicToDisplayBlob(blob);
};
