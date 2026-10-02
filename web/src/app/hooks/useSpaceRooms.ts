import { createContext, useContext, useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { useAccount, useStreamItems } from '../../backend/hooks';
import { allRoomsAtom } from '../state/room-list/roomList';
import { SpaceListItem, joinedSpaceHierarchy } from '../state/rooms';
import { useRooms } from './useRooms';

const SpaceIdContext = createContext<string | null>(null);

export const SpaceIdProvider = SpaceIdContext.Provider;

/** The space the page is in. */
export const useSpaceId = (): string => {
  const spaceId = useContext(SpaceIdContext);
  if (!spaceId) throw new Error('Space not provided!');
  return spaceId;
};

export const useSpaceIdOptionally = (): string | null => useContext(SpaceIdContext);

/**
 * The room list of a space: the space and the joined spaces below it as
 * headings, each followed by its joined rooms.
 *
 * `excludeRoom` leaves rooms out of the list; `sortByActivity` says which
 * headings sort their rooms by activity instead of by the order of the space.
 */
export const useJoinedSpaceHierarchy = (
  spaceId: string,
  excludeRoom: (parentId: string, roomId: string) => boolean,
  sortByActivity: (spaceId: string) => boolean
): SpaceListItem[] => {
  const rooms = useRooms();
  const spaces = useStreamItems('spaces', {}, useAccount());
  const joinedRooms = useAtomValue(allRoomsAtom);

  return useMemo(
    () =>
      joinedSpaceHierarchy(
        spaceId,
        new Map(spaces.map((space) => [space.roomId, space])),
        rooms,
        new Set(joinedRooms),
        excludeRoom,
        sortByActivity
      ),
    [spaceId, spaces, rooms, joinedRooms, excludeRoom, sortByActivity]
  );
};
