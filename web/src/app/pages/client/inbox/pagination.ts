/** A cursor must advance within this filter's list. */
export const nextNotificationCursor = (
  token: string | undefined,
  used: readonly string[]
): string | undefined => (token && !used.includes(token) ? token : undefined);

/**
 * The homeserver's rows as just listed (`fresh`, newest first), with the
 * rows listed before (`previous`) that are older than all of them while the
 * list goes on past them (`more`): a list fetched again, page by page, ends
 * earlier when newer rows have come at its top, and what it shows past that
 * end stays until paging reaches it again. A row within the span listed
 * again that the new answer leaves out has left; so has every row past the
 * end of a list that does not go on.
 */
export const keepListedTail = <T extends { ts: number }>(
  fresh: readonly T[],
  previous: readonly T[],
  more: boolean,
  key: (row: T) => string
): T[] => {
  if (!more || previous.length === 0) return [...fresh];
  const oldest = fresh.reduce((min, row) => Math.min(min, row.ts), Infinity);
  const listed = new Set(fresh.map(key));
  const tail = previous.filter((row) => row.ts <= oldest && !listed.has(key(row)));
  return tail.length === 0 ? [...fresh] : [...fresh, ...tail];
};
