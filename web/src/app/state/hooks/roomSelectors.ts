import { useMemo } from 'react';
import type { RoomToParents } from '../../../types/matrix/room';
import { Rooms, allParents, isSpaceRoom } from '../rooms';
import { RoomsAtom, SpaceChildSelectorFactory, useSpaceChildren } from './roomList';

export { useSpaceChildren };
export type { RoomSelector, RoomsAtom, SpaceChildSelectorFactory } from './roomList';

type Place = (roomToParents: RoomToParents, roomId: string, spaceId: string) => boolean;

const anywhere: Place = () => true;
const inNoSpace: Place = (roomToParents, roomId) => !roomToParents.has(roomId);
const belowTheSpace: Place = (roomToParents, roomId, spaceId) =>
  allParents(roomToParents, roomId).has(spaceId);

/** Which rooms a list has. `direct` left out takes direct chats and others alike. */
type Rule = { kind: 'room' | 'space'; direct?: boolean; place: Place };

const RULES = {
  homeRooms: { kind: 'room', direct: false, place: inNoSpace },
  people: { kind: 'room', direct: true, place: anywhere },
  spaces: { kind: 'space', place: anywhere },
  railSpaces: { kind: 'space', place: inNoSpace },
  roomsBelow: { kind: 'room', place: belowTheSpace },
  searchedBelow: { kind: 'room', direct: false, place: belowTheSpace },
  spacesBelow: { kind: 'space', place: belowTheSpace },
} satisfies Record<string, Rule>;

// For the rules that do not ask.
const NO_PARENTS: RoomToParents = new Map();
const NO_DIRECTS = new Set<string>();

/** `rule` for `useSpaceChildren`. A room that `rooms` does not know fits none. */
const useRule = (
  { kind, direct, place }: Rule,
  rooms: Rooms,
  roomToParents = NO_PARENTS,
  mDirects = NO_DIRECTS
): SpaceChildSelectorFactory =>
  useMemo(
    () => (spaceId) => (roomId) => {
      const room = rooms.get(roomId);
      if (!room || isSpaceRoom(room) !== (kind === 'space')) return false;
      if (direct !== undefined && mDirects.has(roomId) !== direct) return false;
      return place(roomToParents, roomId, spaceId);
    },
    [kind, direct, place, rooms, roomToParents, mDirects]
  );

/** The space of the lists that are of no space. */
const NO_SPACE = '';

export const useOrphanRooms = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  mDirects: Set<string>,
  roomToParents: RoomToParents
): string[] =>
  useSpaceChildren(roomsAtom, NO_SPACE, useRule(RULES.homeRooms, rooms, roomToParents, mDirects));

export const useDirects = (rooms: Rooms, roomsAtom: RoomsAtom, mDirects: Set<string>): string[] =>
  useSpaceChildren(roomsAtom, NO_SPACE, useRule(RULES.people, rooms, undefined, mDirects));

export const useSpaces = (rooms: Rooms, roomsAtom: RoomsAtom): string[] =>
  useSpaceChildren(roomsAtom, NO_SPACE, useRule(RULES.spaces, rooms));

export const useOrphanSpaces = (
  rooms: Rooms,
  roomsAtom: RoomsAtom,
  roomToParents: RoomToParents
): string[] =>
  useSpaceChildren(roomsAtom, NO_SPACE, useRule(RULES.railSpaces, rooms, roomToParents));

export const useRecursiveChildScope = (rooms: Rooms, roomToParents: RoomToParents) =>
  useRule(RULES.roomsBelow, rooms, roomToParents);

export const useRecursiveChildRoomScope = (
  rooms: Rooms,
  mDirects: Set<string>,
  roomToParents: RoomToParents
) => useRule(RULES.searchedBelow, rooms, roomToParents, mDirects);

export const useRecursiveChildSpaceScope = (rooms: Rooms, roomToParents: RoomToParents) =>
  useRule(RULES.spacesBelow, rooms, roomToParents);
