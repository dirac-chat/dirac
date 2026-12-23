/**
 * The order keys of a space's rooms: every text of up to so many characters
 * of a range, in the order they sort in. Each has its place in that order,
 * from 1, so that a key between two others is a place between theirs.
 */
export class ASCIILexicalTable {
  private readonly startCode: number;

  private readonly endCode: number;

  /** How many texts, the empty one too, have at most so many characters. */
  private readonly counts: number[];

  constructor(startCode: number, endCode: number, maxStrWidth: number) {
    if (startCode > endCode || startCode < 0 || endCode > 128 || maxStrWidth <= 0) {
      throw new Error('these characters and this length make no order key');
    }
    this.startCode = startCode;
    this.endCode = endCode;
    this.counts = [1];
    for (let width = 1; width <= maxStrWidth; width += 1) {
      this.counts.push(1 + (endCode - startCode + 1) * this.counts[width - 1]);
    }
    if (!Number.isSafeInteger(this.counts[maxStrWidth])) {
      throw new Error('there are more order keys than can be counted');
    }
  }

  /** How many keys there are. */
  get size(): number {
    return this.counts[this.counts.length - 1] - 1;
  }

  /** Whether a text is a key. */
  has(str: string): boolean {
    if (str.length === 0 || str.length >= this.counts.length) return false;
    return Array.from({ length: str.length }, (_, i) => str.charCodeAt(i)).every(
      (code) => code >= this.startCode && code <= this.endCode
    );
  }

  /** The place of a key. */
  placeOf(key: string): number {
    let place = 0;
    for (let i = 0; i < key.length; i += 1) {
      // The text up to here comes first, then all that go on with a lower
      // character.
      const below = this.counts[this.counts.length - 2 - i];
      place += 1 + (key.charCodeAt(i) - this.startCode) * below;
    }
    return place;
  }

  /** The key at a place. */
  keyAt(place: number): string {
    let key = '';
    let left = place;
    while (left > 0) {
      const below = this.counts[this.counts.length - 2 - key.length];
      const character = Math.floor((left - 1) / below);
      key += String.fromCharCode(this.startCode + character);
      left -= 1 + character * below;
    }
    return key;
  }
}

/** `count` places spread evenly between two others; undefined without room. */
const placesBetween = (low: number, high: number, count: number): number[] | undefined => {
  const gap = high - low;
  if (gap <= count) return undefined;
  return Array.from({ length: count }, (_, i) => low + Math.floor((gap * (i + 1)) / (count + 1)));
};

/**
 * A key for every item of a list in its new order, given those that have one.
 * They keep theirs, and the others get one between their neighbors, as far
 * from them as can be. Where there is no such key, or the given ones are not
 * in order, all get new ones. Undefined when the list is longer than the table.
 */
export const orderKeys = (
  lex: ASCIILexicalTable,
  keys: Array<string | undefined>
): Array<string> | undefined => {
  const filled: string[] = [];
  let low = 0;
  let missing = 0;
  /** Fills the gap before the place `high`. */
  const fill = (high: number): boolean => {
    if (missing === 0) return true;
    const places = placesBetween(low, high, missing);
    places?.forEach((place) => filled.push(lex.keyAt(place)));
    missing = 0;
    return places !== undefined;
  };

  const complete = keys.every((key) => key !== undefined);
  const fits =
    keys.every((key) => {
      if (key === undefined) {
        missing += 1;
        return true;
      }
      const place = lex.placeOf(key);
      if (!fill(place) || (place < low && !complete)) return false;
      filled.push(key);
      low = place;
      return true;
    }) && fill(lex.size + 1);
  if (fits) return filled;

  return placesBetween(0, lex.size + 1, keys.length)?.map((place) => lex.keyAt(place));
};
