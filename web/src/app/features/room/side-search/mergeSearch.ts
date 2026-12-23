// One list of results from the two searches: this device's index for the
// encrypted rooms and the homeserver's for the others. Each answers newest
// first, a page at a time; the list shows a row only once nothing still
// unloaded on either side can be newer, so rows shown never move.
import type { ResultGroup, ResultItem } from '../../message-search/useMessageSearch';
import type { IndexState } from '../../../../backend/protocol.gen';

export type MergeRow = {
  roomId: string;
  item: ResultItem;
  side: number;
  /** By relevance: the row's place among its own search's rows. */
  place?: number;
};

export type MergeSide = {
  /** The pages loaded so far, newest first. */
  groups: ResultGroup[];
  /** Whether the side has pages still to load. */
  hasMore: boolean;
  /**
   * How far the side has read, as a time, where it read further than the
   * rows it kept (a search that left rows out on this device): nothing
   * still unloaded comes before it.
   */
  reached?: number;
};

export type Merged = {
  /** The rows that can be shown, newest first. */
  rows: MergeRow[];
  /** The side whose next page lets more rows show, if one does. */
  next?: number;
  /** Whether more rows can still come. */
  more: boolean;
};

/**
 * Merges the loaded pages of each side, newest first (or `oldest` first). A
 * side with more to load holds back every row older than its oldest loaded
 * row (or than where it read to): one of its next rows could be newer. A
 * row seen on both sides shows once.
 */
export const mergeNewest = (sides: MergeSide[], oldestFirst = false): Merged => {
  // Ordered by `ts`, largest first.
  const ts = (row: MergeRow) =>
    oldestFirst ? -row.item.event.origin_server_ts : row.item.event.origin_server_ts;
  const seen = new Set<string>();
  const all: MergeRow[] = [];
  const oldest: Array<number | undefined> = sides.map(() => undefined);
  sides.forEach((side, index) => {
    side.groups.forEach((group) =>
      group.items.forEach((item) => {
        const at = oldestFirst ? -item.event.origin_server_ts : item.event.origin_server_ts;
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
    const reached = side.reached === undefined ? undefined : side.reached * (oldestFirst ? -1 : 1);
    const loaded = oldest[index];
    const at =
      loaded !== undefined && reached !== undefined
        ? Math.min(loaded, reached)
        : loaded ?? reached ?? Infinity;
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

/**
 * Merges the loaded pages of each side by their own order, as by relevance,
 * whose scores the two searches do not share: each side's best first, one
 * from each in turn. A side with more to load holds the list back where its
 * loaded rows run out. A row seen on both sides shows once.
 */
export const mergeTurns = (sides: MergeSide[]): Merged => {
  const lists = sides.map((side, index) =>
    side.groups.flatMap((group) =>
      group.items.map((item): MergeRow => ({ roomId: group.roomId, item, side: index }))
    )
  );
  const seen = new Set<string>();
  const rows: MergeRow[] = [];
  let next: number | undefined;
  const longest = Math.max(0, ...lists.map((rowsOf) => rowsOf.length));
  for (let turn = 0; turn <= longest && next === undefined; turn += 1) {
    for (let index = 0; index < lists.length; index += 1) {
      const row = lists[index][turn];
      if (!row) {
        if (sides[index].hasMore) {
          next = index;
          break;
        }
      } else if (!seen.has(row.item.event.event_id)) {
        seen.add(row.item.event.event_id);
        rows.push(row);
      }
    }
  }
  return { rows, next, more: sides.some((side) => side.hasMore) };
};

/**
 * Whether it is known what a search can read, so that one reading nothing
 * may say it found nothing: the login and the ignored users are known and,
 * when the search covers encrypted rooms this device can search, the index
 * has said its state and is not still opening or busy. Until then nothing
 * is said of the results, not "No results".
 */
export const searchDecided = (
  ready: boolean,
  indexState: Pick<IndexState, 'unavailable'> | undefined,
  encryptedRooms: number,
  indexUsable: boolean
): boolean => {
  if (!ready) return false;
  if (encryptedRooms === 0 || !indexUsable) return true;
  if (indexState === undefined) return false;
  return indexState.unavailable !== 'opening' && indexState.unavailable !== 'busy';
};
