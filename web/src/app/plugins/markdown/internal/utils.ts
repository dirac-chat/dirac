// What stands where in a line of Markdown. A long line may have tens of
// thousands of signs, so each of these is found in one pass over the line, and
// looked up by its place afterwards.

/** The signs that make a format, alone or in rows. */
const SIGN = /[*_~`|]/;

/** What begins a block at the start of a line, after the backslashes that keep it from doing so. */
export const BLOCK_START = /^(\\*)(>|```|(?:#{1,6}|[-*]|(?:\d{1,3}|[A-Za-z])\.) +)/;

/** Signs of one kind beside each other, or code from its first backtick to its last. */
export type Row = { start: number; end: number };
export type Code = Row & { ticks: number };

const isSpace = (sign: string): boolean => /\s/.test(sign);

/**
 * For each place in the text where the address began that goes on there, the
 * last one if there are more, or -1. An address ends with a space; one that
 * stands in code is none.
 */
export const addressesIn = (text: string, codes: Code[] = []): Int32Array => {
  const begun = new Int32Array(text.length + 1).fill(-1);
  const found = Array.from(text.matchAll(/(?:https?|ftp|mailto|magnet):\/\//g));
  if (found.length === 0) return begun;
  let [address, code] = [0, 0];
  let last = -1;
  for (let at = 0; at < text.length; at += 1) {
    if (code < codes.length && codes[code].start === at) {
      const { end } = codes[code];
      begun.fill(last, at, end);
      at = end - 1;
      code += 1;
      while (address < found.length && found[address].index < end) address += 1;
    } else {
      begun[at] = last;
      if (isSpace(text[at])) last = -1;
      if (address < found.length && at === found[address].index + found[address][0].length - 1) {
        last = found[address].index;
        address += 1;
      }
    }
  }
  begun[text.length] = last;
  return begun;
};

/** The code in a line: it ends at the next row of as many backticks as it begins with. */
export const codesIn = (text: string): Code[] => {
  const rows = Array.from(text.matchAll(/`+/g));
  if (rows.length < 2) return [];
  const addresses = addressesIn(text);
  // For each row the next one of its length.
  const ends = new Array<number | undefined>(rows.length);
  const nextOf = new Map<number, number>();
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { length } = rows[index][0];
    ends[index] = nextOf.get(length);
    nextOf.set(length, index);
  }
  const codes: Code[] = [];
  let done = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const { 0: ticks, index: start } = rows[index];
    const last = ends[index];
    if (last !== undefined && text[start - 1] !== '\\' && addresses[start] < done) {
      done = rows[last].index + ticks.length;
      codes.push({ start, end: done, ticks: ticks.length });
      index = last;
    }
  }
  return codes;
};

/** A text with a backslash before each of its signs, but for those of an address. */
export const withBackslashes = (text: string): string => {
  if (!SIGN.test(text)) return text;
  const addresses = addressesIn(text);
  return text.replace(/[*_~`|]/g, (sign, at) => (addresses[at] < 0 ? `\\${sign}` : sign));
};

/** The same text again. */
export const withoutBackslashes = (text: string): string => {
  if (!text.includes('\\')) return text;
  const addresses = addressesIn(text);
  return text.replace(/\\([*_~`|])/g, (both, sign, at) => (addresses[at] < 0 ? sign : both));
};
