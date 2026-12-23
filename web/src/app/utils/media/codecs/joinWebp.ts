/* eslint-disable no-bitwise */

// Puts WebP animations that were encoded one after the other into one.

const u32 = (bytes: Uint8Array, at: number) =>
  (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
const u24 = (bytes: Uint8Array, at: number) =>
  bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
const le = (value: number, length: number) =>
  Array.from({ length }, (_, index) => (value >>> (8 * index)) & 255);
const text = (value: string) => Array.from(value, (letter) => letter.charCodeAt(0));

type Chunk = { type: string; from: number; data: number; ends: number };

const chunksOf = (bytes: Uint8Array): Chunk[] => {
  const chunks: Chunk[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const length = u32(bytes, at + 4);
    const ends = at + 8 + length + (length % 2);
    if (ends > bytes.length) throw new Error('Damaged picture');
    chunks.push({
      type: String.fromCharCode(...bytes.subarray(at, at + 4)),
      from: at,
      data: at + 8,
      ends,
    });
    at = ends;
  }
  return chunks;
};

/** One part of an animation, as it was encoded, and how long each of its frames is shown. */
export type WebpPart = { bytes: Uint8Array; durations: number[] };

const REPLACE = 2;

/**
 * The frames of one part, for a picture of `width` by `height`. The first one
 * covers all of the picture and replaces what was there: nothing of the part
 * before shows through it.
 */
const framesOf = ({ bytes, durations }: WebpPart, width: number, height: number): Uint8Array[] => {
  const chunks = chunksOf(bytes);
  const total = durations.reduce((sum, one) => sum + one, 0);
  const frames = chunks.filter(({ type }) => type === 'ANMF');
  if (!frames.length) {
    // Frames that are all the same came back as one still picture.
    const picture = chunks.filter(({ type }) => ['ALPH', 'VP8 ', 'VP8L'].includes(type));
    if (!picture.length) throw new Error('No picture came back');
    const length = picture.reduce((sum, { from, ends }) => sum + ends - from, 16);
    const frame = new Uint8Array(8 + length);
    frame.set([...text('ANMF'), ...le(length, 4), ...le(0, 6)]);
    frame.set([...le(width - 1, 3), ...le(height - 1, 3), ...le(total, 3), REPLACE], 14);
    let at = 24;
    picture.forEach(({ from, ends }) => {
      frame.set(bytes.subarray(from, ends), at);
      at += ends - from;
    });
    return [frame];
  }
  let left = total;
  return frames.map(({ from, ends }, index) => {
    const frame = new Uint8Array(bytes.subarray(from, ends));
    if (index === 0) {
      const covers =
        u24(frame, 8) === 0 &&
        u24(frame, 11) === 0 &&
        u24(frame, 14) === width - 1 &&
        u24(frame, 17) === height - 1;
      if (!covers) throw new Error('A part does not begin with a whole picture');
      frame[23] |= REPLACE;
    }
    // The encoder guesses how long the last frame is shown, and puts frames
    // that are the same together: the times are those of the source.
    let time = u24(frame, 20);
    if (frames.length === durations.length) time = durations[index];
    else if (index === frames.length - 1) time = Math.max(1, left);
    left -= time;
    frame.set(le(time, 3), 20);
    return frame;
  });
};

/** The parts, one after the other, as one animation; `loops` of 0 never ends. */
export const joinWebp = (
  parts: WebpPart[],
  width: number,
  height: number,
  loops: number
): Uint8Array<ArrayBuffer> => {
  const frames = parts.flatMap((part) => framesOf(part, width, height));
  const alpha = parts.some(({ bytes }) =>
    chunksOf(bytes).some(({ type, data }) => type === 'VP8X' && (bytes[data] & 0x10) !== 0)
  );
  const head = [
    ...text('WEBPVP8X'),
    ...le(10, 4),
    2 | (alpha ? 0x10 : 0),
    ...le(0, 3),
    ...le(width - 1, 3),
    ...le(height - 1, 3),
    ...text('ANIM'),
    ...le(6, 4),
    ...le(0, 4),
    ...le(Math.min(loops, 0xffff), 2),
  ];
  const length = frames.reduce((sum, frame) => sum + frame.length, head.length);
  const file = new Uint8Array(8 + length);
  file.set([...text('RIFF'), ...le(length, 4), ...head]);
  let at = 8 + head.length;
  frames.forEach((frame) => {
    file.set(frame, at);
    at += frame.length;
  });
  return file;
};
