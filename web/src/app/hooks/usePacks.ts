import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import {
  useAccount,
  useSignIn,
  useStreamItems,
  useStreamItemsByKey,
  useStreamItemsOfMany,
  useReplica,
} from '../../backend/hooks';
import { RoomStateEvent, RoomSummary } from '../../backend/protocol.gen';
import {
  EmoteRoomsContent,
  ImagePack,
  ImageUsage,
  PackAddress,
  PackContent,
  favoriteRooms,
  isFavorite,
} from '../plugins/custom-emoji';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { allParents } from '../state/rooms';
import { useAccountDataContent } from './useRooms';

const USER_PACK = 'im.ponies.user_emotes';
const EMOTE_ROOMS = 'im.ponies.emote_rooms';
const ROOM_PACK = 'im.ponies.room_emotes';

const NO_ROOMS: readonly string[] = [];

const isJoined = (room: RoomSummary | undefined) => room?.membership === 'joined';

/**
 * The rooms among `ids` that `wanted` accepts, re-rendering when a room joins
 * or leaves the answer: the rooms store keeps its identity as rooms change,
 * so a memo keyed on it would not see a pack room just joined. `ids` and
 * `wanted` must keep their identity between renders.
 */
const useRoomsWhere = (
  ids: readonly string[],
  wanted: (room: RoomSummary | undefined) => boolean
): readonly string[] => {
  const replica = useReplica();
  const account = useAccount();
  const signIn = useSignIn();
  const rooms = useMemo(
    () => replica.store('rooms', {}, account, signIn),
    [replica, account, signIn]
  );
  const get = useCallback(
    () => ids.filter((id) => wanted(rooms.get(id))).join('\n'),
    [rooms, ids, wanted]
  );
  const listed = useSyncExternalStore(rooms.subscribe, get);
  return useMemo(() => (listed ? listed.split('\n') : NO_ROOMS), [listed]);
};

/** The rooms whose packs the user enabled everywhere. */
const useEnabledRoomIds = (emoteRooms: EmoteRoomsContent | undefined): readonly string[] =>
  useMemo(() => {
    const enabled = Object.keys(favoriteRooms(emoteRooms));
    return enabled.length > 0 ? enabled : NO_ROOMS;
  }, [emoteRooms]);

/**
 * The emoji and sticker packs that apply in a room: the user's own pack, the
 * packs the user enabled everywhere, and the packs of the room and of the
 * spaces it is in. Without a room, only the first two.
 */
export const useRelevantPacks = (usage: ImageUsage, roomId?: string): ImagePack[] => {
  const account = useAccount();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const userContent = useAccountDataContent<PackContent>(USER_PACK);
  const emoteRooms = useAccountDataContent<EmoteRoomsContent>(EMOTE_ROOMS);

  // The rooms whose packs apply here, the room itself first.
  const localCandidates = useMemo(
    () => (roomId ? [roomId, ...allParents(roomToParents, roomId)] : NO_ROOMS),
    [roomId, roomToParents]
  );
  const localRoomIds = useRoomsWhere(localCandidates, isJoined);
  const globalRoomIds = useRoomsWhere(useEnabledRoomIds(emoteRooms), isJoined);

  const roomIds = useMemo(
    () => Array.from(new Set([...globalRoomIds, ...localRoomIds])),
    [globalRoomIds, localRoomIds]
  );
  const params = useMemo(() => roomIds.map((id) => ({ roomId: id, type: ROOM_PACK })), [roomIds]);
  const states = useStreamItemsOfMany('roomState', params, account);

  return useMemo(() => {
    const packs: ImagePack[] = [];
    const seen = new Set<string>();
    const add = (pack: ImagePack) => {
      if (seen.has(pack.id) || pack.deleted) return;
      seen.add(pack.id);
      packs.push(pack);
    };

    if (userContent && typeof userContent === 'object') {
      add(new ImagePack(account, userContent, undefined));
    }

    const packsOf = (id: string, wanted?: (stateKey: string) => boolean) => {
      const index = roomIds.indexOf(id);
      (states[index] ?? []).forEach((event) => {
        if (wanted && !wanted(event.stateKey)) return;
        const content = event.content as PackContent | null;
        if (!content || typeof content !== 'object') return;
        add(
          new ImagePack(
            event.eventId ?? `${id}/${event.stateKey}`,
            content,
            new PackAddress(id, event.stateKey)
          )
        );
      });
    };

    globalRoomIds.forEach((id) => packsOf(id, (stateKey) => isFavorite(emoteRooms, id, stateKey)));
    localRoomIds.forEach((id) => packsOf(id));

    return packs.filter((pack) => pack.getImages(usage).length > 0);
  }, [account, userContent, emoteRooms, states, roomIds, globalRoomIds, localRoomIds, usage]);
};

/** What each pack is called: by its own name, else by its room's; null for a room not known. */
export const usePackNames = (packs: ImagePack[]): (string | null)[] => {
  const roomIds = packs.flatMap(({ address }) => address?.roomId ?? []);
  const rooms = useStreamItemsByKey('rooms', {}, useAccount(), roomIds);
  const names = new Map(rooms.map((room) => [room?.roomId, room?.name]));
  return packs.map(({ meta, address }) => {
    if (meta.name) return meta.name;
    return address ? names.get(address.roomId) ?? null : 'Your Own Pack';
  });
};

const packOfState = (
  roomId: string,
  event: Pick<RoomStateEvent, 'stateKey' | 'eventId' | 'content'>
): ImagePack | undefined => {
  const content = event.content as PackContent | null;
  if (!content || typeof content !== 'object') return undefined;
  return new ImagePack(
    event.eventId ?? `${roomId}/${event.stateKey}`,
    content,
    new PackAddress(roomId, event.stateKey)
  );
};

/** Every pack of a room, the deleted ones included. */
export const useRoomPacks = (roomId: string): ImagePack[] => {
  const params = useMemo(() => ({ roomId, type: ROOM_PACK }), [roomId]);
  const states = useStreamItems('roomState', params, useAccount());
  return useMemo(
    () => states.flatMap((event) => packOfState(roomId, event) ?? []),
    [roomId, states]
  );
};
