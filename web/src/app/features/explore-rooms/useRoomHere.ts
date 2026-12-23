import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAccount, useReplica, useSignIn } from '../../../backend/hooks';
import type { RoomSummary } from '../../../backend/protocol.gen';
import type { Rooms } from '../../state/rooms';

const byAlias = new WeakMap<readonly RoomSummary[], ReadonlyMap<string, RoomSummary>>();

/** The joined room of an address, looked up once per version of the room list. */
const joinedOfAlias = (rooms: Rooms, alias: string): RoomSummary | undefined => {
  const all = rooms.all();
  let known = byAlias.get(all);
  if (!known) {
    known = new Map(
      all.flatMap(
        (room): Array<[string, RoomSummary]> =>
          room.canonicalAlias && room.membership === 'joined' && !room.tombstoned
            ? [[room.canonicalAlias, room]]
            : []
      )
    );
    byAlias.set(all, known);
  }
  return known.get(alias);
};

/** The account's own room of an ID or an address, whether it is in it or invited to it. */
export const useRoomHere = (
  roomId: string | undefined,
  alias: string | undefined
): RoomSummary | undefined => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const store = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const get = useCallback(() => {
    const room = roomId ? store.get(roomId) : undefined;
    if (room?.membership === 'joined' || !alias) return room;
    return joinedOfAlias(store, alias) ?? room;
  }, [store, roomId, alias]);
  return useSyncExternalStore(store.subscribe, get);
};
