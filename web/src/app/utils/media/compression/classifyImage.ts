/* eslint-disable no-bitwise, no-continue */

// Cheap-ish classification of an outgoing image into a compression category,
// plus the alpha probe and the PNG text-chunk exclusion. Reads the full byte
// buffer (consistent with inspectAnimatedImageFile, which already does), so the
// text-chunk scan is exhaustive and we never destroy a character card.

import { inspectAnimatedImageBytes } from '../animatedImage';
import { PNG_PAYLOAD_KEYWORDS, readPngKeyword } from './pngChunks';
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

export const sniffImageFormat = (bytes: Uint8Array): RawFormat => {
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

type PngFacts = {
  hasAlpha: boolean;
  // Distinct payload keywords (character card / AI-gen) found, in file order.
  // Also records every text-chunk keyword seen, for the console log.
  payloadKeywords: string[];
  textKeywords: string[];
};

const inspectPngChunks = (bytes: Uint8Array): PngFacts => {
  let offset = 8;
  let hasAlpha = false;
  const payloadKeywords: string[] = [];
  const textKeywords: string[] = [];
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
      const keyword = readPngKeyword(bytes, dataStart, length);
      textKeywords.push(keyword);
      if (PNG_PAYLOAD_KEYWORDS.has(keyword) && !payloadKeywords.includes(keyword)) {
        payloadKeywords.push(keyword);
      }
    }
    if (type === 'IEND') break;
    offset = dataStart + length + 4; // skip data + CRC
  }
  return { hasAlpha, payloadKeywords, textKeywords };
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
  const format = sniffImageFormat(bytes);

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
    hasPayloadChunk: false,
  };

  // Vector / unknown / non-raster: never compress, never strip.
  if (mimeType === 'image/svg+xml' || format === 'unknown') {
    return base;
  }

  let hasAlpha = false;
  let pngFacts: PngFacts | null = null;

  if (format === 'png') {
    pngFacts = inspectPngChunks(bytes);
    hasAlpha = pngFacts.hasAlpha;
  } else if (format === 'webp') {
    hasAlpha = webpHasAlpha(bytes);
  } else if (format === 'gif' && !inspection.animated) {
    hasAlpha = gifHasTransparency(bytes);
  }

  const payloadKeywords = pngFacts?.payloadKeywords ?? [];
  base.hasAlpha = hasAlpha;
  base.hasPayloadChunk = payloadKeywords.length > 0;

  // PNGs carrying a character-card / AI-gen payload chunk: rather than refuse to
  // compress, route through the transparent (PNG-out) path and copy the chunks
  // onto the result (see compressStillImage), so the embedded data survives. An
  // animated PNG can't keep its format through the WebP encoder, so for that one
  // case we still exclude to avoid silently dropping the payload.
  if (format === 'png' && payloadKeywords.length > 0) {
    base.payloadKeywords = payloadKeywords;
    if (inspection.animated) {
      base.excluded = true;
      base.excludedReason = `Animated PNG carrying ${payloadKeywords.join(
        ', '
      )} data (kept as-is to preserve it)`;
      // eslint-disable-next-line no-console
      console.info(
        `[image-compression] animated PNG excluded to preserve payload: ${payloadKeywords.join(
          ', '
        )}`
      );
      return base;
    }
    base.category = 'transparent';
    base.preserveMetadata = true;
    // eslint-disable-next-line no-console
    console.info(
      `[image-compression] PNG routed to metadata-preserving compression: ${payloadKeywords.join(
        ', '
      )} (all text chunks present: ${pngFacts?.textKeywords.join(', ') || 'none'})`
    );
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

// A declared alpha channel (PNG colorType 4/6 or tRNS, WebP alpha bit, GIF
// transparent-index flag) does NOT mean any pixel is actually transparent —
// RGBA screenshots/exports are routinely fully opaque. Decode and scan the
// alpha channel so we don't trap recompressible images in the transparent
// (lossless-only) path. Probe is downscaled to bound memory; any real
// transparency survives area-averaging as a sub-255 alpha.
const ALPHA_PROBE_MAX_LONG_EDGE = 2048;

const hasTransparentPixels = async (file: Blob): Promise<boolean> => {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return true; // can't decode → assume transparency, never risk flattening
  }
  try {
    const longEdge = Math.max(bitmap.width, bitmap.height);
    const scale = longEdge > ALPHA_PROBE_MAX_LONG_EDGE ? ALPHA_PROBE_MAX_LONG_EDGE / longEdge : 1;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return true;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 255) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    bitmap.close();
  }
};

// Category to fall back to when the alpha channel turns out to be unused.
const opaqueCategory = (format: string, bytes: Uint8Array): CompressionCategory => {
  if (
    format === 'jpeg' ||
    format === 'avif' ||
    format === 'heic' ||
    (format === 'webp' && webpIsLossy(bytes))
  ) {
    return 'lossy';
  }
  return 'lossless';
};

export const classifyImage = async (
  file: Blob,
  mimeType?: string
): Promise<ImageClassification> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const classification = classifyImageBytes(bytes, mimeType ?? file.type, file.size);

  // Confirm the alpha channel is actually used before committing to the
  // transparent path; otherwise re-route to the recompressible category. Skip
  // for payload PNGs — they're forced onto the PNG-out path to keep their format
  // regardless of whether the alpha channel is used.
  if (classification.category === 'transparent' && !classification.preserveMetadata) {
    const transparent = await hasTransparentPixels(file);
    if (!transparent) {
      classification.hasAlpha = false;
      classification.category = opaqueCategory(classification.format, bytes);
      // eslint-disable-next-line no-console
      console.info(
        `[image-compression] alpha channel present but fully opaque; reclassified ${classification.format} as "${classification.category}"`
      );
    }
  }

  return classification;
};
