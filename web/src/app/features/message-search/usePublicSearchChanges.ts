import { useLayoutEffect, useRef } from 'react';
import { useStreamValuesOfMany } from '../../../backend/hooks';
import type { EventChanges } from '../../../backend/protocol.gen';
import type { ResultGroup } from './useMessageSearch';

type ChangedResults = Map<string, Set<string> | 'all'>;

export const unchangedSearchGroups = (
  groups: ResultGroup[],
  changed: ChangedResults
): ResultGroup[] =>
  groups.flatMap((group) => {
    const ids = changed.get(group.roomId);
    if (ids === 'all') return [];
    if (!ids) return [group];
    const items = group.items.filter(({ event }) => !ids.has(event.event_id));
    return items.length > 0 ? [{ ...group, items }] : [];
  });

/** Follow changes to open results without open timelines in their rooms. */
export const usePublicSearchChanges = (
  account: string,
  slot: string | undefined,
  groups: ResultGroup[],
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
      const seen = before?.get(roomId);
      if (!snapshot) {
        if (seen) now.set(roomId, seen);
        return;
      }
      now.set(roomId, snapshot);
      if (snapshot === seen) return;
      const seq = seen?.seq ?? 0;
      const oldest = snapshot.recent[0]?.seq;
      if (
        snapshot.seq < seq ||
        snapshot.missed !== (seen?.missed ?? 0) ||
        (oldest !== undefined && oldest > seq + 1)
      ) {
        changed.set(roomId, 'all');
        return;
      }
      const ids = new Set(
        snapshot.recent.filter((change) => change.seq > seq).map(({ eventId }) => eventId)
      );
      if (ids.size) changed.set(roomId, ids);
    });
    previous.current = { slot, snapshots: now };
    if (
      groups.some(({ roomId, items }) => {
        const ids = changed.get(roomId);
        return ids === 'all' || (ids && items.some(({ event }) => ids.has(event.event_id)));
      })
    ) {
      onChange(changed);
    }
  });
};
