import { useCallback } from 'react';
import type { RoomToParents } from '../../../types/matrix/room';
import { Rooms, allParents, isChatRoom, isSpaceRoom } from '../rooms';
import { RoomsAtom, SpaceChildSelectorFactory, useSelectedRooms } from './roomList';

export { useSpaceChildren } from './roomList';
export type { RoomSelector, RoomsAtom, SpaceChildSelectorFactory } from './roomList';

/** The rooms in no space that are not direct chats. */
export const useOrphanRooms = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): string[] =>
  useSelectedRooms(
    roomsAtom,
    useCallback(
      (roomId) =>
        isChatRoom(rooms.get(roomId)) && !mDirects.has(roomId) && !roomToParents.has(roomId),
      [rooms, mDirects, roomToParents]
    )
  );

/** Every direct chat, those in spaces too. */
export const useDirects = (rooms: Rooms, roomsAtom: RoomsAtom, mDirects: Set<string>): string[] =>
  useSelectedRooms(
    roomsAtom,
    useCallback(
      (roomId) => isChatRoom(rooms.get(roomId)) && mDirects.has(roomId),
      [rooms, mDirects]
    )
  );

/** Every space. */
export const useSpaces = (rooms: Rooms, roomsAtom: RoomsAtom): string[] =>
  useSelectedRooms(
    roomsAtom,
    useCallback((roomId) => isSpaceRoom(rooms.get(roomId)), [rooms])
  );

/** The spaces in no other space. */
export const useOrphanSpaces = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  roomToParents: RoomToParents
): string[] =>
  useSelectedRooms(
    roomsAtom,
    useCallback(
      (roomId) => isSpaceRoom(rooms.get(roomId)) && !roomToParents.has(roomId),
      [rooms, roomToParents]
    )
  );

// What `useSpaceChildren` chooses of a space, each at any depth below it.

/** Its rooms, direct chats too. */
export const useRecursiveChildScope = (
  rooms: Rooms,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (spaceId) => (roomId) =>
      isChatRoom(rooms.get(roomId)) && allParents(roomToParents, roomId).has(spaceId),
    [rooms, roomToParents]
  );

/** Its rooms without direct chats. */
export const useRecursiveChildRoomScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (spaceId) => (roomId) =>
      isChatRoom(rooms.get(roomId)) &&
      !mDirects.has(roomId) &&
      allParents(roomToParents, roomId).has(spaceId),
    [rooms, mDirects, roomToParents]
  );

/** The spaces below it. */
export const useRecursiveChildSpaceScope = (
  rooms: Rooms,
  roomToParents: RoomToParents
): SpaceChildSelectorFactory =>
  useCallback(
    (spaceId) => (roomId) =>
      isSpaceRoom(rooms.get(roomId)) && allParents(roomToParents, roomId).has(spaceId),
    [rooms, roomToParents]
  );
