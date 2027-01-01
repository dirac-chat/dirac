import type { EventChanges } from '../../../backend/protocol.gen';
import type { FoundMessage } from './searchResults';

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
export const resultChanged = (
  item: FoundMessage,
  ids: Set<string> | 'all',
  maybe = false
): boolean =>
  ids === 'all' ||
  ids.has(item.event.event_id) ||
  (item.editId !== undefined && ids.has(item.editId)) ||
  (maybe && item.edited === true && ids.size > 0);
