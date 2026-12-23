/** Numbers from 0 to 1 that look random and are the same for the same seed. */
export type Chance = () => number;

export const chanceOf = (seed: number): Chance => {
  let state = Math.floor(seed) % 4_294_967_296;
  return () => {
    /* eslint-disable no-bitwise */
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    /* eslint-enable no-bitwise */
  };
};

/** A seed of its own for each name. */
export const seedOf = (name: string): number =>
  Array.from(name).reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) % 1_000_003, 7);

/** A soft line from 0 to 1 that rises and falls about every `length`. */
export const rolling = (seed: number, at: number, length: number): number => {
  const place = at / length;
  const from = Math.floor(place);
  const part = place - from;
  const ease = part * part * (3 - 2 * part);
  const height = (index: number) => chanceOf(seed + index * 7919)();
  return height(from) * (1 - ease) + height(from + 1) * ease;
};
