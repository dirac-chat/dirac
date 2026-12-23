import { useMemo } from 'react';
import { Atom, atom, useAtomValue } from 'jotai';
import { compareRoomsEqual } from '../room-list/utils';

export type RoomsAtom = Atom<string[]>;
export type RoomSelector = (roomId: string) => boolean | undefined;
export type SpaceChildSelectorFactory = (parentId: string) => RoomSelector;

/**
 * The rooms of `roomsAtom` that `selector` chooses, in its order. The list is
 * the same array until other rooms are chosen, so a change to the rest of the
 * rooms does not draw it again.
 */
const selectedRoomsAtom = (roomsAtom: RoomsAtom, selector: RoomSelector): Atom<string[]> => {
  let selected: string[] = [];
  return atom((get) => {
    const rooms = get(roomsAtom).filter(selector);
    if (!compareRoomsEqual(selected, rooms)) selected = rooms;
    return selected;
  });
};

/** `selector` must keep its identity while it chooses alike. */
export const useSelectedRooms = (roomsAtom: RoomsAtom, selector: RoomSelector): string[] =>
  useAtomValue(useMemo(() => selectedRoomsAtom(roomsAtom, selector), [roomsAtom, selector]));

/** The rooms `selectorFactory` chooses for the space `spaceId`. */
export const useSpaceChildren = (
  roomsAtom: RoomsAtom,
  spaceId: string,
  selectorFactory: SpaceChildSelectorFactory
): string[] =>
  useSelectedRooms(
    roomsAtom,
    useMemo(() => selectorFactory(spaceId), [selectorFactory, spaceId])
  );
