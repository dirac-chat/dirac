import { useCallback } from 'react';
import { getAllParents } from '../../utils/room';
import { RoomToParents } from '../../../types/matrix/room';
import { Rooms, isChatRoom, isSpaceRoom, isUnsupportedRoom } from '../rooms';
import {
  RoomSelector,
  RoomsAtom,
  SpaceChildSelectorFactory,
  useSelectedRooms,
  useSpaceChildren,
} from './roomList';

// The room list selectors, reading rooms from the replica. Each picks the
// room IDs of one list out of an atom of room IDs.

export { useSpaceChildren };
export type { RoomSelector, RoomsAtom, SpaceChildSelectorFactory };

/** Rooms anywhere below a space. */
export const useRecursiveChildScope = (
  rooms: Rooms,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      roomToParents.has(roomId) &&
      getAllParents(roomToParents, roomId).has(parentId),
    [rooms, roomToParents]
  );

/** Spaces directly in a space. */
export const useChildSpaceScope = (
  rooms: Rooms,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isSpaceRoom(rooms.get(roomId)) && roomToParents.get(roomId)?.has(parentId),
    [rooms, roomToParents]
  );

/** Spaces anywhere below a space. */
export const useRecursiveChildSpaceScope = (
  rooms: Rooms,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isSpaceRoom(rooms.get(roomId)) &&
      roomToParents.has(roomId) &&
      getAllParents(roomToParents, roomId).has(parentId),
    [rooms, roomToParents]
  );

/** Rooms directly in a space that are not direct chats. */
export const useChildRoomScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      !mDirects.has(roomId) &&
      roomToParents.get(roomId)?.has(parentId),
    [rooms, mDirects, roomToParents]
  );

/** Rooms anywhere below a space that are not direct chats. */
export const useRecursiveChildRoomScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      !mDirects.has(roomId) &&
      roomToParents.has(roomId) &&
      getAllParents(roomToParents, roomId).has(parentId),
    [rooms, mDirects, roomToParents]
  );

/** Direct chats directly in a space. */
export const useChildDirectScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      mDirects.has(roomId) &&
      roomToParents.get(roomId)?.has(parentId),
    [rooms, mDirects, roomToParents]
  );

/** Direct chats anywhere below a space. */
export const useRecursiveChildDirectScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (parentId: string) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      mDirects.has(roomId) &&
      roomToParents.has(roomId) &&
      getAllParents(roomToParents, roomId).has(parentId),
    [rooms, mDirects, roomToParents]
  );

export const useSpaces = (rooms: Rooms, roomsAtom: RoomsAtom) => {
  const selector: RoomSelector = useCallback((roomId) => isSpaceRoom(rooms.get(roomId)), [rooms]);
  return useSelectedRooms(roomsAtom, selector);
};

/** Spaces that are in no other space: the ones the sidebar shows. */
export const useOrphanSpaces = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  roomToParents: RoomToParents
) => {
  const selector: RoomSelector = useCallback(
    (roomId) => isSpaceRoom(rooms.get(roomId)) && !roomToParents.has(roomId),
    [rooms, roomToParents]
  );
  return useSelectedRooms(roomsAtom, selector);
};

/** Rooms that are in no space and are not direct chats: the home list. */
export const useOrphanRooms = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  mDirects: Set<string>,
  roomToParents: RoomToParents
) => {
  const selector: RoomSelector = useCallback(
    (roomId) =>
      isChatRoom(rooms.get(roomId)) && !mDirects.has(roomId) && !roomToParents.has(roomId),
    [rooms, mDirects, roomToParents]
  );
  return useSelectedRooms(roomsAtom, selector);
};

/** Direct chats. */
export const useDirects = (rooms: Rooms, roomsAtom: RoomsAtom, mDirects: Set<string>) => {
  const selector: RoomSelector = useCallback(
    (roomId) => isChatRoom(rooms.get(roomId)) && mDirects.has(roomId),
    [rooms, mDirects]
  );
  return useSelectedRooms(roomsAtom, selector);
};

export const useUnsupportedRooms = (rooms: Rooms, roomsAtom: RoomsAtom) => {
  const selector: RoomSelector = useCallback(
    (roomId) => isUnsupportedRoom(rooms.get(roomId)),
    [rooms]
  );
  return useSelectedRooms(roomsAtom, selector);
};
