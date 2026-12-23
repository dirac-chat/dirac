/* eslint-disable no-bitwise, no-continue */

import { AnimatedImageFormat, AnimatedImageInspection } from './animatedThumbnailTypes';

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const WEBP_RIFF = 'RIFF';
const WEBP_WEBP = 'WEBP';
const GIF_87A = 'GIF87a';
const GIF_89A = 'GIF89a';

export const ANIMATED_THUMBNAIL_TRIGGER_SIZE_BYTES = 1 * 1024 * 1024;
export const ANIMATED_THUMBNAIL_PATHOLOGICAL_LONG_EDGE = 2048;
export const ANIMATED_THUMBNAIL_PATHOLOGICAL_TOTAL_PIXELS = 4_000_000;

const textDecoder = new TextDecoder('ascii');

const readAscii = (bytes: Uint8Array, start: number, length: number): string =>
  textDecoder.decode(bytes.subarray(start, start + length));

const readUint16LE = (bytes: Uint8Array, start: number): number =>
  bytes[start] | (bytes[start + 1] << 8);

const readUint24LE = (bytes: Uint8Array, start: number): number =>
  bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16);

const readUint32LE = (bytes: Uint8Array, start: number): number =>
  (bytes[start] | (bytes[start + 1] << 8) | (bytes[start + 2] << 16) | (bytes[start + 3] << 24)) >>>
  0;

const readUint32BE = (bytes: Uint8Array, start: number): number =>
  ((bytes[start] << 24) | (bytes[start + 1] << 16) | (bytes[start + 2] << 8) | bytes[start + 3]) >>>
  0;

export const isPathologicalResolution = (width?: number, height?: number): boolean => {
  if (!width || !height) return false;
  return (
    Math.max(width, height) > ANIMATED_THUMBNAIL_PATHOLOGICAL_LONG_EDGE ||
    width * height > ANIMATED_THUMBNAIL_PATHOLOGICAL_TOTAL_PIXELS
  );
};

const inspectGif = (bytes: Uint8Array, size: number): AnimatedImageInspection | undefined => {
  const header = readAscii(bytes, 0, 6);
  if (header !== GIF_87A && header !== GIF_89A) return undefined;

  const width = readUint16LE(bytes, 6);
  const height = readUint16LE(bytes, 8);
  let offset = 13;
  const packed = bytes[10];
  if ((packed & 0x80) !== 0) {
    offset += 3 * 2 ** ((packed & 0x07) + 1);
  }

  let frameCount = 0;
  while (offset < bytes.length) {
    const blockType = bytes[offset];
    offset += 1;

    if (blockType === 0x3b) break;

    if (blockType === 0x21) {
      const label = bytes[offset];
      offset += 1;
      if (label === 0xf9) {
        const blockSize = bytes[offset];
        offset += 1 + blockSize + 1;
        continue;
      }
      const headerSize = bytes[offset];
      offset += 1 + headerSize;
      while (offset < bytes.length) {
        const subBlockSize = bytes[offset];
        offset += 1;
        if (subBlockSize === 0) break;
        offset += subBlockSize;
      }
      continue;
    }

    if (blockType === 0x2c) {
      frameCount += 1;
      offset += 8;
      const imagePacked = bytes[offset];
      offset += 1;
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * 2 ** ((imagePacked & 0x07) + 1);
      }
      offset += 1;
      while (offset < bytes.length) {
        const subBlockSize = bytes[offset];
        offset += 1;
        if (subBlockSize === 0) break;
        offset += subBlockSize;
      }
      continue;
    }

    break;
  }

  return {
    format: 'gif',
    mimeType: 'image/gif',
    animated: frameCount > 1,
    width,
    height,
    size,
    frameCount,
    pathologicallyLarge: isPathologicalResolution(width, height),
  };
};

const inspectPng = (bytes: Uint8Array, size: number): AnimatedImageInspection | undefined => {
  if (bytes.length < PNG_SIGNATURE.length) return undefined;
  if (!PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return undefined;

  let offset = PNG_SIGNATURE.length;
  let width: number | undefined;
  let height: number | undefined;
  let frameCount: number | undefined;
  let loopCount: number | undefined;
  let animated = false;

  while (offset + 8 <= bytes.length) {
    const chunkLength = readUint32BE(bytes, offset);
    offset += 4;
    const chunkType = readAscii(bytes, offset, 4);
    offset += 4;
    // Lengths are unsigned; every accepted chunk must fit and advance past
    // its header/CRC. Never let malformed remote bytes move the cursor back.
    if (chunkLength > bytes.length - offset - 4) break;

    if (chunkType === 'IHDR' && chunkLength >= 8) {
      width = readUint32BE(bytes, offset);
      height = readUint32BE(bytes, offset + 4);
    }
    if (chunkType === 'acTL' && chunkLength >= 8) {
      animated = true;
      frameCount = readUint32BE(bytes, offset);
      loopCount = readUint32BE(bytes, offset + 4);
    }
    if (chunkType === 'IEND') break;

    offset += chunkLength + 4;
  }

  return {
    format: animated ? 'apng' : 'unknown',
    mimeType: animated ? 'image/apng' : 'image/png',
    animated,
    width,
    height,
    size,
    frameCount,
    loopCount,
    pathologicallyLarge: isPathologicalResolution(width, height),
  };
};

const inspectWebp = (bytes: Uint8Array, size: number): AnimatedImageInspection | undefined => {
  if (bytes.length < 16) return undefined;
  if (readAscii(bytes, 0, 4) !== WEBP_RIFF || readAscii(bytes, 8, 4) !== WEBP_WEBP) {
    return undefined;
  }

  let offset = 12;
  let animated = false;
  let width: number | undefined;
  let height: number | undefined;
  let frameCount = 0;

  while (offset + 8 <= bytes.length) {
    const chunkType = readAscii(bytes, offset, 4);
    const chunkLength = readUint32LE(bytes, offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;
    // A chunk cut off by the end of what was read (a file's head) still
    // gives what its first bytes hold.
    const available = Math.min(chunkLength, bytes.length - chunkStart);

    if (chunkType === 'VP8X' && available >= 10) {
      const flags = bytes[chunkStart];
      animated = (flags & 0x02) !== 0;
      width = readUint24LE(bytes, chunkStart + 4) + 1;
      height = readUint24LE(bytes, chunkStart + 7) + 1;
    } else if (chunkType === 'VP8L' && available >= 5) {
      const bits =
        bytes[chunkStart + 1] |
        (bytes[chunkStart + 2] << 8) |
        (bytes[chunkStart + 3] << 16) |
        (bytes[chunkStart + 4] << 24);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    } else if (chunkType === 'ANIM') {
      animated = true;
    } else if (chunkType === 'ANMF') {
      animated = true;
      frameCount += 1;
    }

    if (available < chunkLength) break;
    offset = chunkEnd + (chunkLength % 2);
  }

  return {
    format: animated ? 'webp' : 'unknown',
    mimeType: 'image/webp',
    animated,
    width,
    height,
    size,
    frameCount: frameCount || undefined,
    pathologicallyLarge: isPathologicalResolution(width, height),
  };
};

const inspectAvif = (bytes: Uint8Array, size: number): AnimatedImageInspection | undefined => {
  if (bytes.length < 16 || readAscii(bytes, 4, 4) !== 'ftyp') return undefined;
  const length = readUint32BE(bytes, 0);
  if (length < 16 || length > bytes.length || length % 4 !== 0) return undefined;
  const brands = [readAscii(bytes, 8, 4)];
  for (let offset = 16; offset < length; offset += 4) brands.push(readAscii(bytes, offset, 4));
  if (!brands.includes('avif') && !brands.includes('avis')) return undefined;
  return {
    format: 'avif',
    mimeType: 'image/avif',
    animated: brands.includes('avis'),
    size,
    pathologicallyLarge: false,
  };
};

export const inspectAnimatedImageBytes = (
  bytes: Uint8Array,
  size = bytes.byteLength
): AnimatedImageInspection => {
  const gif = inspectGif(bytes, size);
  if (gif) return gif;

  const png = inspectPng(bytes, size);
  if (png) return png;

  const webp = inspectWebp(bytes, size);
  if (webp) return webp;

  const avif = inspectAvif(bytes, size);
  if (avif) return avif;

  return {
    format: 'unknown',
    animated: false,
    size,
    pathologicallyLarge: false,
  };
};

// What a file's first bytes settle. A PNG's animation control comes before
// its first image data, and a WebP with an extended header says in it whether
// it is animated, so a still picture of any size is known from its head. Only
// a GIF or an animated WebP, whose frames are counted, is read whole.
const HEAD_BYTES = 64 * 1024;
const MOST_HEAD_CHUNKS = 100;

const readSlice = async (file: Blob, start: number, end: number): Promise<Uint8Array> =>
  new Uint8Array(await file.slice(start, end).arrayBuffer());

/** A PNG's chunks up to its first image data, read chunk by chunk from the file. */
const pngHead = async (file: Blob): Promise<Uint8Array | undefined> => {
  const parts: Uint8Array[] = [PNG_SIGNATURE];
  let offset = PNG_SIGNATURE.length;
  let length = offset;
  while (offset + 8 <= file.size) {
    // eslint-disable-next-line no-await-in-loop
    const header = await readSlice(file, offset, offset + 8);
    const chunkLength = readUint32BE(header, 0);
    const chunkType = readAscii(header, 4, 4);
    if (chunkType === 'IDAT' || chunkType === 'IEND') {
      parts.push(header, new Uint8Array(4));
      length += 12;
      break;
    }
    // Ancillary chunks before the image are small and few; a huge one is not
    // read, and of very many the whole file is read at once.
    if (chunkLength > HEAD_BYTES || parts.length > MOST_HEAD_CHUNKS) return undefined;
    // eslint-disable-next-line no-await-in-loop
    const chunk = await readSlice(file, offset, offset + 12 + chunkLength);
    if (chunk.length < 12 + chunkLength) break;
    parts.push(chunk);
    length += chunk.length;
    offset += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  parts.forEach((part) => {
    bytes.set(part, at);
    at += part.length;
  });
  return bytes;
};

export const inspectAnimatedImageFile = async (file: Blob): Promise<AnimatedImageInspection> => {
  const head = await readSlice(file, 0, HEAD_BYTES);
  if (head.length === file.size) return inspectAnimatedImageBytes(head);
  if (PNG_SIGNATURE.every((value, index) => head[index] === value)) {
    const chunks = await pngHead(file);
    if (chunks) return inspectAnimatedImageBytes(chunks, file.size);
  } else if (readAscii(head, 0, 3) !== 'GIF') {
    const inspection = inspectAnimatedImageBytes(head, file.size);
    const isWebp = readAscii(head, 0, 4) === WEBP_RIFF && readAscii(head, 8, 4) === WEBP_WEBP;
    if (!isWebp || !inspection.animated) return inspection;
  }
  return inspectAnimatedImageBytes(new Uint8Array(await file.arrayBuffer()));
};

export const shouldAttemptAnimatedThumbnailPreparation = (
  inspection: AnimatedImageInspection
): boolean =>
  inspection.animated &&
  (inspection.size > ANIMATED_THUMBNAIL_TRIGGER_SIZE_BYTES || inspection.pathologicallyLarge);

export const getAnimatedImageMimeType = (format: AnimatedImageFormat): string | undefined => {
  if (format === 'gif') return 'image/gif';
  if (format === 'apng') return 'image/apng';
  if (format === 'webp') return 'image/webp';
  if (format === 'avif') return 'image/avif';
  return undefined;
};
