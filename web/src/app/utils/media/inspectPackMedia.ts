/* eslint-disable no-continue */
import { classifyImageBytes } from './compression/classifyImage';

// Read JPEG SOF without allocating a potentially huge decoded bitmap.
const jpegDimensions = (bytes: Uint8Array): { width: number; height: number } | undefined => {
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 255) return undefined;
    offset += 1;
    const marker = bytes[offset];
    if (marker === 255) continue;
    offset += 1;
    if (marker === 217 || marker === 218) return undefined;
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return undefined;
    if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
      if (length < 8) return undefined;
      return {
        height: bytes[offset + 3] * 256 + bytes[offset + 4],
        width: bytes[offset + 5] * 256 + bytes[offset + 6],
      };
    }
    offset += length;
  }
  return undefined;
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
