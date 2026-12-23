import { useEffect, useLayoutEffect, useRef } from 'react';
import { useCommand, useStreamValuesOfMany } from '../../../../backend/hooks';
import type { Rooms } from '../../../state/rooms';
import { changesSince, resultChanged } from '../../message-search/usePublicSearchChanges';
import { readAsDeleted, roomsLeft } from './removals';
import type { ResultStore, StoredRow } from './resultStore';

/** How many messages are read at once to see whether they were deleted. */
const CHECKS_AT_ONCE = 4;

/**
 * The only two ways a row leaves a search's results, both followed here:
 * its message deleted, and its room left.
 *
 * A change to the events of a room with rows is looked into: each row it may
 * touch is read afresh from the homeserver, and a row goes only when that
 * read says its message is redacted (`readAsDeleted`). An edit updates the
 * row where it stands, and the searches are read again (`refresh`). A room
 * goes only when its membership says it was left (`roomsLeft`). A row is
 * never taken out because a search, a read or a list did not have it.
 */
export const useStoreRemovals = (
  account: string,
  store: ResultStore,
  roomStore: Rooms,
  refresh: () => void
): void => {
  const command = useCommand();
  const rooms = store.roomIds();
  const snapshots = useStreamValuesOfMany(
    'eventChanges',
    rooms.map((roomId) => ({ roomId })),
    account
  );

  // A room of the rows is left once its membership says so: in the list
  // of rooms, or, where the list no longer has it (a leave takes it out,
  // but so may the list being read again), in the room's own stream.
  const unlisted = rooms.filter((roomId) => roomStore.get(roomId)?.membership !== 'joined');
  const own = useStreamValuesOfMany(
    'room',
    unlisted.map((roomId) => ({ roomId })),
    account
  );
  useLayoutEffect(() => {
    rooms.forEach((roomId) => {
      const room = roomStore.get(roomId);
      if (room) store.knowRoom(room);
    });
    roomsLeft(
      rooms,
      (roomId) => roomStore.get(roomId)?.membership,
      (roomId) => own[unlisted.indexOf(roomId)]?.summary.membership
    ).forEach((roomId) => store.leaveRoom(roomId));
    store.rejoin((roomId) => roomStore.get(roomId)?.membership === 'joined');
  });

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const toCheck: StoredRow[] = [];
    rooms.forEach((roomId, index) => {
      const snapshot = snapshots[index];
      if (!snapshot) return;
      const since = store.followed(roomId);
      store.follow(roomId, snapshot.seq);
      // Followed from the first snapshot on, where no search said up to
      // which change it checked the room's rows. A stream that counts below
      // where the rows were checked was opened again: everything of the
      // room is looked into (`changesSince` says 'all').
      if (since === undefined || snapshot.seq === since) return;
      const ids = changesSince(snapshot, since);
      store.rows.forEach((row) => {
        if (row.roomId === roomId && resultChanged(row.item, ids, true)) toCheck.push(row);
      });
    });
    if (toCheck.length === 0) return;
    // Deleted (the homeserver's copy, read now, is redacted), or what the
    // message says now (its latest edit), or nothing known: a read that
    // failed, or found nothing, keeps the row as it is.
    const reread = async (row: StoredRow): Promise<'deleted' | StoredRow | undefined> => {
      try {
        const message = await command('event.item', {
          roomId: row.roomId,
          eventId: row.key,
          fresh: true,
        });
        if (readAsDeleted(message)) return 'deleted';
        if (message.body.t !== 'message') return undefined;
        const was = row.item.event.content as Record<string, unknown>;
        const now = message.body.content as Record<string, unknown>;
        if (now.body === was.body && now.filename === was.filename) return undefined;
        const content = { ...now };
        if (was['m.relates_to'] !== undefined) {
          content['m.relates_to'] = was['m.relates_to'];
        }
        return { ...row, item: { ...row.item, event: { ...row.item.event, content } } };
      } catch {
        return undefined;
      }
    };
    (async () => {
      for (let start = 0; start < toCheck.length; start += CHECKS_AT_ONCE) {
        const batch = toCheck.slice(start, start + CHECKS_AT_ONCE);
        // eslint-disable-next-line no-await-in-loop
        const read = await Promise.all(batch.map(reread));
        batch.forEach((row, index) => {
          const now = read[index];
          if (now === 'deleted') store.redact(row.key);
          else if (now) store.merge([now]);
        });
      }
      refreshRef.current();
    })();
  });
};
