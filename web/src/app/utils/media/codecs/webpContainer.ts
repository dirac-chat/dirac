const RIFF_WEBP_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const ANIM_CHUNK_FOURCC = 'ANIM';

const textDecoder = new TextDecoder('ascii');

const readFourCc = (bytes: Uint8Array, offset: number): string =>
  textDecoder.decode(bytes.subarray(offset, offset + 4));

const normalizeLoopCount = (loopCount: number): number =>
  Math.min(0xffff, Math.max(0, Math.round(loopCount)));

export const setAnimatedWebpLoopCount = (
  bytes: Uint8Array,
  loopCount: number
): Uint8Array => {
  if (bytes.byteLength < RIFF_WEBP_HEADER_BYTES) {
    return bytes;
  }

  const normalizedLoopCount = normalizeLoopCount(loopCount);
  const output = new Uint8Array(bytes);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);

  let offset = RIFF_WEBP_HEADER_BYTES;
  while (offset + CHUNK_HEADER_BYTES <= output.byteLength) {
    const fourCc = readFourCc(output, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + CHUNK_HEADER_BYTES;
    const chunkEnd = chunkDataOffset + chunkSize;
    if (chunkEnd > output.byteLength) {
      return bytes;
    }

    if (fourCc === ANIM_CHUNK_FOURCC && chunkSize >= 6) {
      view.setUint16(chunkDataOffset + 4, normalizedLoopCount, true);
      return output;
    }

    offset = chunkEnd + (chunkSize % 2);
  }

  return bytes;
};
