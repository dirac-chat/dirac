/* eslint-disable no-bitwise */

// What is handed to the reader of character cards, which works on the page's
// own time and unpacks all that it is given.

/** The names a card's text has in a PNG, in small letters. */
const CARD_TEXTS = new Set([
  'ccv3',
  'chara_card_v3',
  'chara',
  'ccv2',
  'character',
  'charactercard',
  'card',
]);
/** A picture has its card once or twice, in the forms of different versions. */
const MOST_TEXTS = 16;
const MOST_PACKED_TEXTS = 2;

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const u32be = (bytes: Uint8Array, at: number) =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const latin = (bytes: Uint8Array) => String.fromCharCode(...Array.from(bytes));

/** Of a PNG only the texts that may be a card, and any other file as it is. */
export const cardParts = (bytes: Uint8Array): Uint8Array => {
  if (!SIGNATURE.every((value, at) => bytes[at] === value)) return bytes;
  const kept = [bytes.subarray(0, SIGNATURE.length)];
  let packed = 0;
  let at = SIGNATURE.length;
  while (at + 12 <= bytes.length && kept.length <= MOST_TEXTS) {
    const ends = at + 12 + u32be(bytes, at);
    if (ends > bytes.length) break;
    const type = latin(bytes.subarray(at + 4, at + 8));
    if (type === 'tEXt' || type === 'zTXt') {
      // No name is longer than 79 letters.
      const start = bytes.subarray(at + 8, Math.min(ends - 4, at + 88));
      const name = latin(start.subarray(0, Math.max(start.indexOf(0), 0))).toLowerCase();
      if (CARD_TEXTS.has(name) && (type === 'tEXt' || packed < MOST_PACKED_TEXTS)) {
        if (type === 'zTXt') packed += 1;
        kept.push(bytes.subarray(at, ends));
      }
    }
    at = ends;
  }
  const parts = new Uint8Array(kept.reduce((sum, { length }) => sum + length, 0));
  let next = 0;
  kept.forEach((part) => {
    parts.set(part, next);
    next += part.length;
  });
  return parts;
};

/** How much a card's archive may unpack to: its pictures are packed already, its texts are short. */
export const cardArchiveLimit = (bytes: Uint8Array): number =>
  Math.max(32 * 1024 * 1024, 4 * bytes.length);
