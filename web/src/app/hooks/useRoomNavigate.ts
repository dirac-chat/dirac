import { useCallback } from 'react';
import { NavigateOptions, useNavigate } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { getHomeRoomPath, getSpacePath, getSpaceRoomPath } from '../pages/pathUtils';
import { getOrphanParents } from '../utils/room';
import { guessBestParent } from '../utils/bestParent';
import { createNavigationGate } from '../utils/navigationGate';
import { useAccount, useReadStreamValue } from '../../backend/hooks';
import { RoomDetails } from '../../backend/protocol.gen';
import { aliasOrRoomId, roomIdForAlias } from '../state/rooms';
import { chooseRoom, forgetChoice } from '../state/leftRoom';
import { isAddressOf, sideSearchKept } from '../features/room/side-search/sideSearch';
import { useRooms } from './useRooms';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { RoomToParents } from '../../types/matrix/room';
import { useSelectedSpace } from './router/useSelectedSpace';
import { useSetting } from '../state/preferences';

// One for the whole app: a navigation in any component supersedes one still
// looking up where to go in another.
const gate = createNavigationGate(() => window.location.href);

/** Drops a navigation still looking up a room's space: the client it was for is gone. */
export const cancelPendingNavigation = () => gate.cancel();

/** The rest of an address that a room's new address keeps: its query and fragment. */
export type RoomAddressSuffix = { search?: string; hash?: string };

export const useRoomNavigate = (spaceGraph?: RoomToParents) => {
  const navigate = useNavigate();
  const rooms = useRooms();
  const boundParents = useAtomValue(roomToParentsAtom);
  const roomToParents = spaceGraph ?? boundParents;
  const spaceSelectedId = useSelectedSpace();
  const [developerTools] = useSetting('developerTools');
  const account = useAccount();
  const readValue = useReadStreamValue();

  const withThreadParam = useCallback(
    (path: string, threadRootId: string | undefined, keep: RoomAddressSuffix): string => {
      const searchParams = new URLSearchParams(keep.search);
      if (threadRootId) searchParams.set('thread', threadRootId);
      const search = searchParams.toString();
      return `${path}${search ? `?${search}` : ''}${keep.hash ?? ''}`;
    },
    []
  );

  const navigateSpace = useCallback(
    (roomId: string) => {
      gate.begin();
      const roomIdOrAlias = aliasOrRoomId(rooms, roomId);
      navigate(getSpacePath(roomIdOrAlias));
    },
    [rooms, navigate]
  );

  // Within the room already open, the search beside it stays: every way back
  // to its newest messages, out of a thread or to another message keeps it,
  // without having to know of it. `keep` says otherwise what stays.
  // Within it, a message is gone to at once: what is typed and sent next would
  // otherwise keep it waiting on a slow machine, and be scrolled away by it.
  const navigateRoom = useCallback(
    (
      roomId: string,
      eventId?: string,
      givenOpts?: NavigateOptions,
      threadRootId?: string,
      givenKeep?: RoomAddressSuffix
    ) => {
      const isRoom = (idOrAlias: string) =>
        idOrAlias === roomId || roomIdForAlias(rooms, idOrAlias) === roomId;
      const { href } = window.location;
      const keep = givenKeep ?? { search: sideSearchKept(href, isRoom) };
      const opts =
        eventId && isAddressOf(href, isRoom) ? { flushSync: true, ...givenOpts } : givenOpts;
      const current = gate.begin();
      forgetChoice();
      const roomIdOrAlias = aliasOrRoomId(rooms, roomId);
      const openSpaceTimeline = developerTools && spaceSelectedId === roomId;

      const roots = getOrphanParents(roomToParents, roomId);
      // A graph with a cycle can have parents but no roots.
      const parents = roots.length > 0 ? roots : [...(roomToParents.get(roomId) ?? [])];
      const orphanParents = openSpaceTimeline ? [roomId] : parents;
      if (orphanParents.length > 0) {
        const navigateIn = (parentSpace: string) => {
          const pSpaceIdOrAlias = aliasOrRoomId(rooms, parentSpace);
          navigate(
            withThreadParam(
              getSpaceRoomPath(
                pSpaceIdOrAlias,
                openSpaceTimeline ? roomId : roomIdOrAlias,
                eventId
              ),
              threadRootId,
              keep
            ),
            opts
          );
        };
        // A room in several spaces opens in the one that is open, else in
        // the one that shares the most prominent people with it.
        if (
          orphanParents.length === 1 ||
          (spaceSelectedId && orphanParents.includes(spaceSelectedId))
        ) {
          navigateIn(orphanParents.length === 1 ? orphanParents[0] : (spaceSelectedId as string));
          return;
        }
        const ids = [roomId, ...orphanParents];
        const known = account ? chooseRoom(account, roomId) : undefined;
        Promise.all(ids.map((id) => readValue('room', { roomId: id }, account)))
          .then((found) => {
            // The user went somewhere else while the spaces were looked up.
            if (!current()) return;
            const details = new Map<string, RoomDetails>();
            found.forEach((item, index) => {
              if (item) details.set(ids[index], item);
            });
            navigateIn(
              guessBestParent(roomId, orphanParents, (id) => details.get(id)) ?? orphanParents[0]
            );
          })
          .finally(known);
        return;
      }

      // Direct chats and rooms in no space open in Home.
      navigate(withThreadParam(getHomeRoomPath(roomIdOrAlias, eventId), threadRootId, keep), opts);
    },
    [
      rooms,
      navigate,
      spaceSelectedId,
      roomToParents,
      developerTools,
      withThreadParam,
      readValue,
      account,
    ]
  );

  return {
    navigateSpace,
    navigateRoom,
  };
};
