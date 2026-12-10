import { useEffect, useLayoutEffect, useRef } from 'react';
import { BackendError } from '../../../../backend/client';
import { useCommand, useStreamValuesOfMany } from '../../../../backend/hooks';
import type { Rooms } from '../../../state/rooms';
import { changesSince, resultChanged } from '../../message-search/usePublicSearchChanges';
import type { ResultStore, StoredRow } from './resultStore';

/** How many messages are read at once to see whether they were deleted. */
const CHECKS_AT_ONCE = 4;

/**
 * The only two ways a row leaves a search's results, both followed here:
 * its message deleted, and its room left.
 *
 * A change to the events of a room with rows is looked into: each row it may
 * touch is read afresh, and a row goes only when its message is read as
 * deleted (or no longer exists). Any other change, an edit, is left to the
 * searches, read again (`refresh`), whose answers update the rows where they
 * stand. A row is never taken out because a search did not return it.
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

  // A room of the rows gone from the account's rooms, or no longer joined,
  // was left. A room not known yet (the list of rooms still coming in) is
  // not taken for one left.
  useLayoutEffect(() => {
    rooms.forEach((roomId) => {
      const room = roomStore.get(roomId);
      if (room && room.membership === 'joined') {
        store.knowRoom(room);
        return;
      }
      if (
        store.roomOf(roomId) &&
        (!room || room.membership === 'left' || room.membership === 'banned')
      ) {
        store.leaveRoom(roomId);
      }
    });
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
    // Deleted, or what the message says now (its latest edit), or nothing
    // known (a read that failed keeps the row as it is).
    const reread = async (row: StoredRow): Promise<'deleted' | StoredRow | undefined> => {
      try {
        const message = await command('event.item', {
          roomId: row.roomId,
          eventId: row.key,
          fresh: true,
        });
        if (message.body.t === 'redacted') return 'deleted';
        if (message.body.t !== 'message') return undefined;
        const was = row.item.event.content as Record<string, unknown>;
        const now = message.body.content as Record<string, unknown>;
        if (now.body === was.body && now.filename === was.filename) return undefined;
        const content = { ...now };
        if (was['m.relates_to'] !== undefined) {
          content['m.relates_to'] = was['m.relates_to'];
        }
        return { ...row, item: { ...row.item, event: { ...row.item.event, content } } };
      } catch (error) {
        return error instanceof BackendError && error.matrix?.status === 404
          ? 'deleted'
          : undefined;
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
