import { atom } from 'jotai';

export type MDirectAction = { type: 'UPDATE'; rooms: Set<string> };

const directsAtom = atom<Set<string>>(new Set<string>());

/** The direct chats of the account on the screen, kept by `useBindAtoms`. */
export const mDirectAtom = atom<Set<string>, [MDirectAction], undefined>(
  (get) => get(directsAtom),
  (_get, set, { rooms }) => {
    set(directsAtom, rooms);
  }
);
