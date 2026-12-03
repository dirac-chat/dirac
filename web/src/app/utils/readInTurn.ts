/**
 * Reads each item in turn, starting one only once the one before has
 * finished, and keeps what was read, in order, leaving out the items whose
 * read failed.
 */
export const readInTurn = async <T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
  failed?: (item: T, err: unknown) => void
): Promise<R[]> => {
  const done: R[] = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const item of items) {
    try {
      // eslint-disable-next-line no-await-in-loop
      done.push(await read(item));
    } catch (err) {
      failed?.(item, err);
    }
  }
  return done;
};
