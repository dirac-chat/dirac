/** Where a row of a list stood, or stands: how far below the list's start. */
export type RowStart = { key: string; start: number };

/** How many rows beside the one looked at say how far the list moved. */
const NEIGHBORS = 3;

/**
 * How far the rows moved around the one a person looks at (`at`, among the
 * rows that were shown), so that the list can be scrolled by as much and they
 * stay where they are. The most of them say: one that went to another place by
 * itself takes nothing along. As many for two answers leave the list alone if
 * that is one of them. A heading, whose key may name another one by now, is
 * not asked (`undefined` starts).
 */
export const rowsMoved = (
  shown: readonly RowStart[],
  at: number,
  startNow: (key: string) => number | undefined
): number => {
  const votes = new Map<number, number>();
  shown.slice(Math.max(0, at - NEIGHBORS), at + NEIGHBORS + 1).forEach(({ key, start }) => {
    const now = startNow(key);
    if (now === undefined) return;
    votes.set(now - start, (votes.get(now - start) ?? 0) + 1);
  });
  let moved = 0;
  let most = votes.get(0) ?? 0;
  votes.forEach((count, by) => {
    if (count > most) {
      moved = by;
      most = count;
    }
  });
  return moved;
};
