import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  useAccount,
  useCommand,
  useStreamItem,
  useStreamItems,
  useStreamItemsOfMany,
} from '../../backend/hooks';
import { RoomStateEvent } from '../../backend/protocol.gen';
import {
  EmoteRoomsContent,
  ImagePack,
  ImageUsage,
  PackAddress,
  PackContent,
} from '../plugins/custom-emoji';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { allParents } from '../state/rooms';
import { useAccountDataContent, useRooms } from './useRooms';

const USER_PACK = 'im.ponies.user_emotes';
const EMOTE_ROOMS = 'im.ponies.emote_rooms';
const ROOM_PACK = 'im.ponies.room_emotes';

const NO_ROOMS: readonly string[] = [];

/**
 * The emoji and sticker packs that apply in a room: the user's own pack, the
 * packs the user enabled everywhere, and the packs of the room and of the
 * spaces it is in. Without a room, only the first two.
 */
export const useRelevantPacks = (usage: ImageUsage, roomId?: string): ImagePack[] => {
  const account = useAccount();
  const rooms = useRooms();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const userContent = useAccountDataContent<PackContent>(USER_PACK);
  const emoteRooms = useAccountDataContent<EmoteRoomsContent>(EMOTE_ROOMS);

  // The rooms whose packs apply here, the room itself first.
  const localRoomIds = useMemo(
    () =>
      roomId
        ? [roomId, ...allParents(roomToParents, roomId)].filter(
            (id) => rooms.get(id)?.membership === 'joined'
          )
        : NO_ROOMS,
    [roomId, roomToParents, rooms]
  );
  const globalRoomIds = useMemo(() => {
    const enabled = emoteRooms?.rooms;
    if (!enabled || typeof enabled !== 'object') return NO_ROOMS;
    return Object.keys(enabled).filter((id) => rooms.get(id)?.membership === 'joined');
  }, [emoteRooms, rooms]);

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
  const rooms = useRooms();
  const emoteRooms = useAccountDataContent<EmoteRoomsContent>(EMOTE_ROOMS);
  const roomIds = useMemo(() => {
    const enabled = emoteRooms?.rooms;
    if (!enabled || typeof enabled !== 'object') return NO_ROOMS;
    return Object.keys(enabled).filter((id) => rooms.get(id) !== undefined);
  }, [emoteRooms, rooms]);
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
