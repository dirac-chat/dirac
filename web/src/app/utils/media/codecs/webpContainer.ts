const RIFF_WEBP_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const ANIM_CHUNK_FOURCC = 'ANIM';

const textDecoder = new TextDecoder('ascii');

const readFourCc = (bytes: Uint8Array, offset: number): string =>
  textDecoder.decode(bytes.subarray(offset, offset + 4));

const normalizeLoopCount = (loopCount: number): number =>
  Math.min(0xffff, Math.max(0, Math.round(loopCount)));

type AnimChunkLocation = {
  view: DataView;
  chunkDataOffset: number;
};

const locateAnimChunk = (bytes: Uint8Array): AnimChunkLocation | undefined => {
  if (bytes.byteLength < RIFF_WEBP_HEADER_BYTES) {
    return undefined;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = RIFF_WEBP_HEADER_BYTES;
  while (offset + CHUNK_HEADER_BYTES <= bytes.byteLength) {
    const fourCc = readFourCc(bytes, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + CHUNK_HEADER_BYTES;
    const chunkEnd = chunkDataOffset + chunkSize;
    if (chunkEnd > bytes.byteLength) {
      return undefined;
    }

    if (fourCc === ANIM_CHUNK_FOURCC) {
      if (chunkSize < 6) {
        return undefined;
      }
      return { view, chunkDataOffset };
    }

    offset = chunkEnd + (chunkSize % 2);
  }

  return undefined;
};

export const setAnimatedWebpLoopCount = (
  bytes: Uint8Array,
  loopCount: number
): Uint8Array => {
  const output = new Uint8Array(bytes);
  const location = locateAnimChunk(output);
  if (!location) {
    return bytes;
  }

  const normalizedLoopCount = normalizeLoopCount(loopCount);
  location.view.setUint16(location.chunkDataOffset + 4, normalizedLoopCount, true);
  return output;
};

export const getAnimatedWebpLoopCount = (bytes: Uint8Array): number | undefined => {
  const location = locateAnimChunk(bytes);
  if (!location) return undefined;
  return location.view.getUint16(location.chunkDataOffset + 4, true);
};
