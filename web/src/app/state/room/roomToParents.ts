import { atom } from 'jotai';
import type { RoomToParents } from '../../../types/matrix/room';

export type RoomToParentsAction = { type: 'INITIALIZE'; roomToParents: RoomToParents };

const parentsAtom = atom<RoomToParents>(new Map());

/**
 * The spaces that list each room directly, kept by `useBindAtoms`. A room in
 * no space has no entry.
 */
export const roomToParentsAtom = atom<RoomToParents, [RoomToParentsAction], undefined>(
  (get) => get(parentsAtom),
  (_get, set, { roomToParents }) => {
    set(parentsAtom, roomToParents);
  }
);
