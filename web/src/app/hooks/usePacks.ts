import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import {
  useAccount,
  useSignIn,
  useCommand,
  useStreamItem,
  useStreamItems,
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
} from '../plugins/custom-emoji';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { allParents } from '../state/rooms';
import { useAccountDataContent } from './useRooms';

const USER_PACK = 'im.ponies.user_emotes';
const EMOTE_ROOMS = 'im.ponies.emote_rooms';
const ROOM_PACK = 'im.ponies.room_emotes';

const NO_ROOMS: readonly string[] = [];

const isJoined = (room: RoomSummary | undefined) => room?.membership === 'joined';
const isKnown = (room: RoomSummary | undefined) => room !== undefined;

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
    const enabled = emoteRooms?.rooms;
    if (!enabled || typeof enabled !== 'object') return NO_ROOMS;
    return Object.keys(enabled);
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

    globalRoomIds.forEach((id) => {
      const enabled = emoteRooms?.rooms?.[id];
      if (!enabled || typeof enabled !== 'object') return;
      packsOf(id, (stateKey) => !!enabled[stateKey]);
    });
    localRoomIds.forEach((id) => packsOf(id));

    return packs.filter((pack) => pack.getImages(usage).length > 0);
  }, [account, userContent, emoteRooms, states, roomIds, globalRoomIds, localRoomIds, usage]);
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

/** The user's own pack; `undefined` while the account has none. */
export const useUserPack = (): ImagePack | undefined => {
  const account = useAccount();
  const content = useAccountDataContent<PackContent>(USER_PACK);
  return useMemo(
    () =>
      content && typeof content === 'object'
        ? new ImagePack(account, content, undefined)
        : undefined,
    [account, content]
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

/** One pack of a room; `undefined` while the room has none under the key. */
export const useRoomPack = (roomId: string, stateKey: string): ImagePack | undefined => {
  const params = useMemo(() => ({ roomId, type: ROOM_PACK }), [roomId]);
  const event = useStreamItem('roomState', params, useAccount(), stateKey);
  return useMemo(() => (event ? packOfState(roomId, event) : undefined), [roomId, event]);
};

/** The packs the user enabled everywhere, from whichever rooms they are in. */
export const useGlobalPacks = (): ImagePack[] => {
  const account = useAccount();
  const emoteRooms = useAccountDataContent<EmoteRoomsContent>(EMOTE_ROOMS);
  const roomIds = useRoomsWhere(useEnabledRoomIds(emoteRooms), isKnown);
  const params = useMemo(() => roomIds.map((id) => ({ roomId: id, type: ROOM_PACK })), [roomIds]);
  const states = useStreamItemsOfMany('roomState', params, account);

  return useMemo(
    () =>
      roomIds.flatMap((roomId, index) => {
        const enabled = emoteRooms?.rooms?.[roomId];
        if (!enabled || typeof enabled !== 'object') return [];
        return (states[index] ?? []).flatMap((event) =>
          enabled[event.stateKey] ? packOfState(roomId, event) ?? [] : []
        );
      }),
    [roomIds, states, emoteRooms]
  );
};

// How many rooms are asked for their packs at a time.
const PACK_LOOKUP_BATCH = 16;

type RawStateEvent = { state_key?: string; event_id?: string; content?: unknown };

/**
 * The packs of many rooms, read once from what the backend has stored. For
 * choosing among the packs of every room the account is in: keeping a stream
 * open per room would be a stream per room.
 */
export const useRoomsPacksOnce = (roomIds: readonly string[]): ImagePack[] => {
  const command = useCommand();
  const [packs, setPacks] = useState<ImagePack[]>([]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const found: ImagePack[] = [];
      for (let start = 0; start < roomIds.length; start += PACK_LOOKUP_BATCH) {
        const batch = roomIds.slice(start, start + PACK_LOOKUP_BATCH);
        // eslint-disable-next-line no-await-in-loop
        const results = await Promise.all(
          batch.map((roomId) =>
            command('room.getState', { roomId, type: ROOM_PACK }).catch(() => [])
          )
        );
        if (cancelled) return;
        results.forEach((events, index) => {
          (events as RawStateEvent[]).forEach((event) => {
            if (typeof event.state_key !== 'string') return;
            const pack = packOfState(batch[index], {
              stateKey: event.state_key,
              eventId: event.event_id,
              content: (event.content ?? null) as RoomStateEvent['content'],
            });
            if (pack) found.push(pack);
          });
        });
      }
      if (!cancelled) setPacks(found);
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [command, roomIds]);

  return packs;
};
