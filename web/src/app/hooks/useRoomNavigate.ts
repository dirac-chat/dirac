import { useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import { NavigateOptions, useLocation, useNavigate } from 'react-router-dom';
import type { RoomDetails } from '../../backend/protocol.gen';
import type { RoomToParents } from '../../types/matrix/room';
import { useAccount, useReadStreamValue } from '../../backend/hooks';
import { BESIDE_PARAM } from '../features/room/beside/besideAddress';
import { sideSearchKept } from '../features/room/side-search/sideSearch';
import {
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  joinPathComponent,
} from '../pages/pathUtils';
import { isPutRight, leaveSwitch, samePath } from '../state/accountSwitch';
import { showInCallChatAtom } from '../state/callEmbed';
import { chooseRoom, forgetChoice } from '../state/leftRoom';
import { useSetting } from '../state/preferences';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { aliasOrRoomId, isSpaceRoom, roomIdForAlias } from '../state/rooms';
import { guessBestParent } from '../utils/bestParent';
import { createNavigationGate } from '../utils/navigationGate';
import { getAllParents, getOrphanParents } from '../utils/room';
import { useSelectedRoom } from './router/useSelectedRoom';
import { useSelectedSpace } from './router/useSelectedSpace';
import { useRooms } from './useRooms';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';

/** One for the whole app: the room or space asked for last is the one that opens. */
const gate = createNavigationGate(() => window.location.href);

/** Drops a room whose space is still looked up, as when another account opens. */
export const dropRoomNavigation = (): void => gate.cancel();

type Extra = { search?: string; hash?: string };

/**
 * Opens a room or a space of the account at its address: a room in the space
 * that is open if it is in there, else in the outermost space it belongs to
 * or in Home. `parents` are the spaces of the rooms, where the caller knows
 * them better than the room lists do. The functions change with `parents` alone.
 */
export const useRoomNavigate = (parents?: RoomToParents) => {
  const navigate = useNavigate();
  const store = useStore();
  const account = useAccount();
  const rooms = useRooms();
  const readValue = useReadStreamValue();
  const [developerTools] = useSetting('developerTools');
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const here = joinPathComponent(useLocation());
  const openRoom = useSelectedRoom();
  const openSpace = useSelectedSpace();
  const now = { navigate, account, rooms, readValue, developerTools, phone, here };
  const latest = useRef({ ...now, openRoom, openSpace });
  latest.current = { ...now, openRoom, openSpace };

  return useMemo(() => {
    const named = (roomId: string) => aliasOrRoomId(latest.current.rooms, roomId);

    const go = (path: string, options?: NavigateOptions) => {
      const { navigate: open, here: at } = latest.current;
      open(path, { ...options, replace: options?.replace ?? samePath(path, at) });
    };

    /** Drops a room that is still looked up, and what was typed for it: another one is asked for. */
    const dropLast = () => {
      gate.cancel();
      forgetChoice();
    };

    /** The spaces to open the room in: none for Home, several when any of them may be it. */
    const spacesFor = (roomId: string): string[] => {
      const {
        rooms: known,
        openRoom: room,
        openSpace: space,
        developerTools: tools,
      } = latest.current;
      if (tools && isSpaceRoom(known.get(roomId))) return [roomId];
      const toParents = parents ?? store.get(roomToParentsAtom);
      const around = getAllParents(toParents, roomId);
      if (space && around.has(space)) return [space];
      // Home lists every direct chat: one read there stays there.
      if (room === roomId && !space && known.get(roomId)?.isDirect) return [];
      const outermost = getOrphanParents(toParents, roomId);
      return outermost.length > 0 ? outermost : [...(toParents.get(roomId) ?? [])];
    };

    const queryFor = (
      roomId: string,
      thread?: string,
      extra?: Extra,
      inCallChat?: boolean
    ): string => {
      const isRoom = (idOrAlias: string) =>
        idOrAlias === roomId || roomIdForAlias(latest.current.rooms, idOrAlias) === roomId;
      const query = new URLSearchParams(
        extra ? extra.search : sideSearchKept(window.location.href, isRoom)
      );
      if (thread) query.set('thread', thread);
      if (inCallChat) query.delete(BESIDE_PARAM);
      const text = query.toString();
      return (text && `?${text}`) + (extra?.hash ?? '');
    };

    const openIn = (
      space: string | undefined,
      roomId: string,
      eventId: string | undefined,
      rest: string,
      options?: NavigateOptions
    ) => {
      const path = space
        ? getSpaceRoomPath(named(space), named(roomId), eventId)
        : getHomeRoomPath(named(roomId), eventId);
      // To a message of the room that is open: at once. Drawn when there is
      // time, it would wait while the user types, and then take the view from
      // the message they sent meanwhile.
      const flushSync = latest.current.openRoom === roomId && !isPutRight(options?.state);
      go(path + rest, { flushSync, ...options });
    };

    /** Opens the room in the space it most likely belongs to, once their people are known. */
    const lookUp = async (roomId: string, spaces: string[], open: (space: string) => void) => {
      const { account: owner, readValue: read } = latest.current;
      const isLatest = gate.begin();
      const known = chooseRoom(owner, roomId);
      try {
        const people = new Map<string, RoomDetails | undefined>();
        await Promise.all(
          [roomId, ...spaces].map(async (id) => {
            people.set(id, (await read('room', { roomId: id }, owner)) ?? undefined);
          })
        );
        if (!isLatest() || latest.current.account !== owner) return;
        open(guessBestParent(roomId, spaces, (id) => people.get(id)) ?? [...spaces].sort()[0]);
      } finally {
        known();
      }
    };

    return {
      navigateRoom(
        roomId: string,
        eventId?: string,
        options?: NavigateOptions,
        threadRootId?: string,
        extra?: Extra
      ) {
        const spaces = spacesFor(roomId);
        const open = (space: string | undefined) => {
          // Not for an address that is only put right: nobody asked for it.
          const inCallChat =
            !!(eventId || threadRootId) &&
            !isPutRight(options?.state) &&
            store.set(showInCallChatAtom, latest.current.rooms.get(roomId));
          const query = queryFor(roomId, threadRootId, extra, inCallChat);
          openIn(space, roomId, eventId, query, options);
        };
        if (spaces.length > 1) {
          // The address comes only once its space is found: left as of now.
          if (!isPutRight(options?.state)) leaveSwitch();
          lookUp(roomId, spaces, open);
          return;
        }
        dropLast();
        open(spaces[0]);
      },
      navigateSpace(spaceId: string) {
        dropLast();
        // The address of a space leads on to its lobby, but for a phone. One
        // that is there already stays.
        const lobby = getSpaceLobbyPath(named(spaceId));
        const { phone: list, here: at } = latest.current;
        go(!list && samePath(lobby, at) ? lobby : getSpacePath(named(spaceId)));
      },
    };
  }, [store, parents]);
};
