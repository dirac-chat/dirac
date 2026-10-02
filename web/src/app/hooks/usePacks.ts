import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useAccount, useStreamItemsOfMany } from '../../backend/hooks';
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
