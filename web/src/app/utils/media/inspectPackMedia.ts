/* eslint-disable no-continue */
import { classifyImageBytes } from './compression/classifyImage';

// Only inspect the bounded EXIF IFD0; never follow arbitrary TIFF pointers.
const jpegOrientation = (bytes: Uint8Array, start: number, end: number): number | undefined => {
  if (end - start < 14 || String.fromCharCode(...bytes.subarray(start, start + 6)) !== 'Exif\0\0')
    return undefined;
  const tiff = start + 6;
  const little = bytes[tiff] === 73 && bytes[tiff + 1] === 73;
  if (!little && !(bytes[tiff] === 77 && bytes[tiff + 1] === 77)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(tiff + 2, little) !== 42) return undefined;
  const relativeOffset = view.getUint32(tiff + 4, little);
  if (relativeOffset < 8 || relativeOffset > end - tiff - 2) return undefined;
  const directory = tiff + relativeOffset;
  const count = view.getUint16(directory, little);
  for (let i = 0; i < count; i += 1) {
    const entry = directory + 2 + i * 12;
    if (entry + 12 > end) break;
    if (
      view.getUint16(entry, little) === 0x0112 &&
      view.getUint16(entry + 2, little) === 3 &&
      view.getUint32(entry + 4, little) === 1
    ) {
      const orientation = view.getUint16(entry + 8, little);
      return orientation >= 1 && orientation <= 8 ? orientation : undefined;
    }
  }
  return undefined;
};

// Read displayed JPEG dimensions without allocating a potentially huge bitmap.
const jpegDimensions = (bytes: Uint8Array): { width: number; height: number } | undefined => {
  let offset = 2;
  let orientation = 1;
  let dimensions: { width: number; height: number } | undefined;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 255) return undefined;
    offset += 1;
    const marker = bytes[offset];
    if (marker === 255) continue;
    offset += 1;
    if (marker === 217 || marker === 218) break;
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return undefined;
    if (marker === 225)
      orientation = jpegOrientation(bytes, offset + 2, offset + length) ?? orientation;
    if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
      if (length < 8) return undefined;
      dimensions = {
        height: bytes[offset + 3] * 256 + bytes[offset + 4],
        width: bytes[offset + 5] * 256 + bytes[offset + 6],
      };
    }
    offset += length;
  }
  if (dimensions && orientation >= 5) return { width: dimensions.height, height: dimensions.width };
  return dimensions;
};

export const inspectPackMedia = (bytes: Uint8Array, declaredType: string) => {
  // Classification's payload protection is reused, but MIME comes from bytes.
  const result = classifyImageBytes(bytes, '', bytes.length);
  if (result.format === 'jpeg') Object.assign(result, jpegDimensions(bytes));
  if (
    result.format === 'webp' &&
    !result.width &&
    bytes.length >= 30 &&
    String.fromCharCode(...bytes.subarray(12, 16)) === 'VP8 ' &&
    bytes[23] === 157 &&
    bytes[24] === 1 &&
    bytes[25] === 42
  ) {
    result.width = (bytes[26] + bytes[27] * 256) % 16384;
    result.height = (bytes[28] + bytes[29] * 256) % 16384;
  }
  const types: Record<string, string> = {
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    heic: 'image/heic',
    bmp: 'image/bmp',
    tiff: 'image/tiff',
  };
  result.mimeType = types[result.format] ?? declaredType;
  return result;
};
