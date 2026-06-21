/* eslint-disable no-bitwise, no-continue */

// Cheap-ish classification of an outgoing image into a compression category,
// plus the alpha probe and the PNG text-chunk exclusion. Reads the full byte
// buffer (consistent with inspectAnimatedImageFile, which already does), so the
// text-chunk scan is exhaustive and we never destroy a character card.

import { inspectAnimatedImageBytes } from '../animatedImage';
import { CompressionCategory, ImageClassification } from './types';

const textDecoder = new TextDecoder('ascii');
const readAscii = (bytes: Uint8Array, start: number, length: number): string =>
  textDecoder.decode(bytes.subarray(start, start + length));
const readUint32BE = (bytes: Uint8Array, start: number): number =>
  ((bytes[start] << 24) | (bytes[start + 1] << 16) | (bytes[start + 2] << 8) | bytes[start + 3]) >>>
  0;
const readUint32LE = (bytes: Uint8Array, start: number): number =>
  (bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16) | (bytes[start + 3] << 24)) >>>
  0;

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

type RawFormat = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'avif' | 'heic' | 'unknown';

const sniffFormat = (bytes: Uint8Array): RawFormat => {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (bytes.length >= 8 && PNG_SIGNATURE.every((v, i) => bytes[i] === v)) return 'png';
  if (bytes.length >= 6 && readAscii(bytes, 0, 3) === 'GIF') return 'gif';
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return 'tiff';
  }
  if (bytes.length >= 12 && readAscii(bytes, 4, 4) === 'ftyp') {
    const brand = readAscii(bytes, 8, 4);
    if (brand === 'avif' || brand === 'avis') return 'avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'heif' || brand === 'mif1') return 'heic';
  }
  return 'unknown';
};

type PngFacts = { hasAlpha: boolean; hasTextChunks: boolean };

const inspectPngChunks = (bytes: Uint8Array): PngFacts => {
  let offset = 8;
  let hasAlpha = false;
  let hasTextChunks = false;
  while (offset + 8 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const type = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    if (type === 'IHDR' && length >= 10) {
      const colorType = bytes[dataStart + 9];
      if (colorType === 4 || colorType === 6) hasAlpha = true;
    } else if (type === 'tRNS') {
      hasAlpha = true;
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      hasTextChunks = true;
    }
    if (type === 'IEND') break;
    offset = dataStart + length + 4; // skip data + CRC
  }
  return { hasAlpha, hasTextChunks };
};

const webpHasAlpha = (bytes: Uint8Array): boolean => {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = readAscii(bytes, offset, 4);
    const length = readUint32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    if (dataStart > bytes.length) break;
    if (type === 'VP8X' && length >= 1) {
      return (bytes[dataStart] & 0x10) !== 0;
    }
    if (type === 'ALPH') return true;
    if (type === 'VP8L' && length >= 5) {
      // VP8L: signature byte (0x2f), then width(14) height(14) alpha(1) bits,
      // LSB-first — alpha flag is bit 28 → byte 3, bit 4 of the post-sig stream.
      return ((bytes[dataStart + 4] >> 4) & 1) === 1;
    }
    offset = dataStart + length + (length % 2);
  }
  return false;
};

// WebP is "lossy" when it carries a VP8 (not VP8L) bitstream.
const webpIsLossy = (bytes: Uint8Array): boolean => {
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const type = readAscii(bytes, offset, 4);
    const length = readUint32LE(bytes, offset + 4);
    if (type === 'VP8 ') return true;
    if (type === 'VP8L') return false;
    offset = offset + 8 + length + (length % 2);
  }
  return false;
};

const gifHasTransparency = (bytes: Uint8Array): boolean => {
  let offset = 13;
  const packed = bytes[10];
  if ((packed & 0x80) !== 0) offset += 3 * 2 ** ((packed & 0x07) + 1);
  while (offset < bytes.length) {
    const block = bytes[offset];
    offset += 1;
    if (block === 0x3b) break;
    if (block === 0x21) {
      const label = bytes[offset];
      offset += 1;
      if (label === 0xf9) {
        const size = bytes[offset];
        if ((bytes[offset + 1] & 0x01) !== 0) return true;
        offset += 1 + size + 1;
        continue;
      }
      // skip other extension sub-blocks
      while (offset < bytes.length) {
        const sub = bytes[offset];
        offset += 1;
        if (sub === 0) break;
        offset += sub;
      }
      continue;
    }
    if (block === 0x2c) return false; // reached image data without transparent GCE
    break;
  }
  return false;
};

export const classifyImageBytes = (
  bytes: Uint8Array,
  mimeType: string,
  size: number
): ImageClassification => {
  const inspection = inspectAnimatedImageBytes(bytes);
  const format = sniffFormat(bytes);

  const base: ImageClassification = {
    category: null,
    excluded: false,
    mimeType: mimeType || inspection.mimeType || 'application/octet-stream',
    format,
    width: inspection.width,
    height: inspection.height,
    size,
    animated: inspection.animated,
    frameCount: inspection.frameCount,
    hasAlpha: false,
    hasTextChunks: false,
  };

  // Vector / unknown / non-raster: never compress, never strip.
  if (mimeType === 'image/svg+xml' || format === 'unknown') {
    return base;
  }

  let hasAlpha = false;
  let hasTextChunks = false;

  if (format === 'png') {
    const facts = inspectPngChunks(bytes);
    hasAlpha = facts.hasAlpha;
    hasTextChunks = facts.hasTextChunks;
  } else if (format === 'webp') {
    hasAlpha = webpHasAlpha(bytes);
  } else if (format === 'gif' && !inspection.animated) {
    hasAlpha = gifHasTransparency(bytes);
  }

  base.hasAlpha = hasAlpha;
  base.hasTextChunks = hasTextChunks;

  // PNGs carrying tEXt/zTXt/iTXt hold character cards / AI-gen payloads — never
  // recompressible. Excluded from compression (still geo-stripped).
  if (format === 'png' && hasTextChunks) {
    base.excluded = true;
    base.excludedReason = 'Contains embedded text data (character card / generation metadata)';
    return base;
  }

  // Precedence: animation → transparency → lossy-format → lossless remainder.
  let category: CompressionCategory;
  if (inspection.animated) {
    category = 'animated';
  } else if (hasAlpha) {
    category = 'transparent';
  } else if (
    format === 'jpeg' ||
    format === 'avif' ||
    format === 'heic' ||
    (format === 'webp' && webpIsLossy(bytes))
  ) {
    category = 'lossy';
  } else {
    category = 'lossless';
  }

  base.category = category;
  return base;
};

export const classifyImage = async (
  file: Blob,
  mimeType?: string
): Promise<ImageClassification> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return classifyImageBytes(bytes, mimeType ?? file.type, file.size);
};
