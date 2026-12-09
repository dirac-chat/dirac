// One list of results from the two searches: this device's index for the
// encrypted rooms and the homeserver's for the others. Each answers newest
// first, a page at a time; the list shows a row only once nothing still
// unloaded on either side can be newer, so rows shown never move.
import type { ResultGroup, ResultItem } from '../../message-search/useMessageSearch';

export type MergeRow = { roomId: string; item: ResultItem; side: number };

export type MergeSide = {
  /** The pages loaded so far, newest first. */
  groups: ResultGroup[];
  /** Whether the side has pages still to load. */
  hasMore: boolean;
};

export type Merged = {
  /** The rows that can be shown, newest first. */
  rows: MergeRow[];
  /** The side whose next page lets more rows show, if one does. */
  next?: number;
  /** Whether more rows can still come. */
  more: boolean;
};

const ts = (row: MergeRow) => row.item.event.origin_server_ts;

/**
 * Merges the loaded pages of each side, newest first. A side with more to
 * load holds back every row older than its oldest loaded row: one of its
 * next rows could be newer. A row seen on both sides shows once.
 */
export const mergeNewest = (sides: MergeSide[]): Merged => {
  const seen = new Set<string>();
  const all: MergeRow[] = [];
  const oldest: Array<number | undefined> = sides.map(() => undefined);
  sides.forEach((side, index) => {
    side.groups.forEach((group) =>
      group.items.forEach((item) => {
        const at = item.event.origin_server_ts;
        oldest[index] = oldest[index] === undefined ? at : Math.min(oldest[index] as number, at);
        if (seen.has(item.event.event_id)) return;
        seen.add(item.event.event_id);
        all.push({ roomId: group.roomId, item, side: index });
      })
    );
  });
  // The newest of the oldest rows of the sides still loading: below it,
  // nothing is final yet. A side still loading with nothing loaded holds
  // back everything.
  let bound = -Infinity;
  let next: number | undefined;
  sides.forEach((side, index) => {
    if (!side.hasMore) return;
    const at = oldest[index] ?? Infinity;
    if (at > bound) {
      bound = at;
      next = index;
    }
  });
  const rows = all
    .filter((row) => ts(row) > bound || (row.side === next && ts(row) >= bound))
    .sort((a, b) => ts(b) - ts(a) || a.side - b.side);
  return { rows, next, more: sides.some((side) => side.hasMore) };
};

/** Rows of one room in a row, as the result groups show them. */
export const runsByRoom = (rows: MergeRow[]): ResultGroup[] => {
  const groups: ResultGroup[] = [];
  rows.forEach((row) => {
    const last = groups[groups.length - 1];
    if (last && last.roomId === row.roomId) last.items.push(row.item);
    else groups.push({ roomId: row.roomId, items: [row.item] });
  });
  return groups;
};
