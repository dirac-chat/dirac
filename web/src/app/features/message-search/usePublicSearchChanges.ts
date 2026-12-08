import { useCallback, useLayoutEffect, useRef } from 'react';
import { useStreamValuesOfMany } from '../../../backend/hooks';
import type { EventChanges } from '../../../backend/protocol.gen';
import type { ResultGroup, ResultItem } from './useMessageSearch';

type ChangedResults = Map<string, Set<string> | 'all'>;

/**
 * The events of a room changed after `since` in a snapshot of its
 * `eventChanges`: their IDs, or 'all' where changes were missed or have
 * left the snapshot's window.
 */
export const changesSince = (
  snapshot: EventChanges | undefined,
  since: number
): Set<string> | 'all' => {
  if (!snapshot || snapshot.seq === since) return new Set();
  const oldest = snapshot.recent[0]?.seq;
  if (
    snapshot.seq < since ||
    snapshot.missed > since ||
    (oldest !== undefined && oldest > since + 1)
  ) {
    return 'all';
  }
  return new Set(snapshot.recent.filter((change) => change.seq > since).map((c) => c.eventId));
};

/**
 * Whether a change of these events touches a result: its own, or that of the
 * edit whose text it shows. A result whose latest edit is not known by its
 * ID may be touched by any change in its room (`maybe`): it is read again,
 * and kept on screen meanwhile.
 */
export const resultChanged = (item: ResultItem, ids: Set<string> | 'all', maybe = false): boolean =>
  ids === 'all' ||
  ids.has(item.event.event_id) ||
  (item.editId !== undefined && ids.has(item.editId)) ||
  (maybe && item.edited === true && ids.size > 0);

export const unchangedSearchGroups = (
  groups: ResultGroup[],
  changed: ChangedResults
): ResultGroup[] =>
  groups.flatMap((group) => {
    const ids = changed.get(group.roomId);
    if (ids === 'all') return [];
    if (!ids) return [group];
    const items = group.items.filter((item) => !resultChanged(item, ids));
    return items.length > 0 ? [{ ...group, items }] : [];
  });

/**
 * Follow changes to open results without open timelines in their rooms.
 * `seen` gives, per room, the change up to which the search itself checked
 * its results: the following starts there, so that a change during the
 * search is not lost, nor one it took in counted again.
 */
export const usePublicSearchChanges = (
  account: string,
  slot: string | undefined,
  groups: ResultGroup[],
  seen: ReadonlyMap<string, number>,
  onChange: (changed: ChangedResults) => void
) => {
  const rooms = [...new Set(groups.map(({ roomId }) => roomId))];
  const snapshots = useStreamValuesOfMany(
    'eventChanges',
    rooms.map((roomId) => ({ roomId })),
    account
  );
  const previous = useRef<{
    slot: string | undefined;
    snapshots: Map<string, EventChanges>;
  }>({ slot, snapshots: new Map() });

  useLayoutEffect(() => {
    const before = previous.current.slot === slot ? previous.current.snapshots : undefined;
    const now = new Map<string, EventChanges>();
    const changed: ChangedResults = new Map();
    rooms.forEach((roomId, i) => {
      const snapshot = snapshots[i];
      const last = before?.get(roomId);
      if (!snapshot) {
        if (last) now.set(roomId, last);
        return;
      }
      now.set(roomId, snapshot);
      if (snapshot === last) return;
      const ids = changesSince(snapshot, last?.seq ?? seen.get(roomId) ?? 0);
      if (ids === 'all' || ids.size) changed.set(roomId, ids);
    });
    previous.current = { slot, snapshots: now };
    if (
      groups.some(({ roomId, items }) => {
        const ids = changed.get(roomId);
        return !!ids && items.some((item) => resultChanged(item, ids, true));
      })
    ) {
      onChange(changed);
    }
  });

  /** Per room, the change up to which the rows were followed. */
  return useCallback((): Record<string, number> => {
    const followed: Record<string, number> = {};
    seen.forEach((seq, roomId) => {
      followed[roomId] = seq;
    });
    previous.current.snapshots.forEach((snapshot, roomId) => {
      followed[roomId] = snapshot.seq;
    });
    return followed;
  }, [seen]);
};
