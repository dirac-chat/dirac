import { useMemo } from 'react';
import { Atom, atom, useAtomValue } from 'jotai';
import { compareRoomsEqual } from '../room-list/utils';

export type RoomsAtom = Atom<string[]>;
export type RoomSelector = (roomId: string) => boolean | undefined;
export type SpaceChildSelectorFactory = (parentId: string) => RoomSelector;

/**
 * The rooms of `roomsAtom` that `selectorFactory` chooses for the space, in
 * their order there. The list is the same array until other rooms are chosen,
 * so a change to the rest of the rooms does not draw it again; the factory must
 * keep its identity for that.
 */
export const useSpaceChildren = (
  roomsAtom: RoomsAtom,
  spaceId: string,
  selectorFactory: SpaceChildSelectorFactory
): string[] => {
  const childrenAtom = useMemo(() => {
    const isChild = selectorFactory(spaceId);
    let children: string[] = [];
    return atom((get) => {
      const now = get(roomsAtom).filter((roomId) => isChild(roomId));
      if (!compareRoomsEqual(children, now)) children = now;
      return children;
    });
  }, [roomsAtom, spaceId, selectorFactory]);

  return useAtomValue(childrenAtom);
};
