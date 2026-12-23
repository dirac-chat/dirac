export type SortFunc<T> = (a: T, b: T) => number;

/** The oldest first. */
export const byTsOldToNew: SortFunc<number> = (a, b) => a - b;

/**
 * The lowest order key first, by character code, and items without a key
 * last. Equal keys give 0, so that the caller's next rule decides.
 */
export const byOrderKey: SortFunc<string | undefined> = (a, b) => {
  if (!a || !b) return Number(!a) - Number(!b);
  if (a === b) return 0;
  return a < b ? -1 : 1;
};
