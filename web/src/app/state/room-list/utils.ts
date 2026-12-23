import { atom } from 'jotai';

export type RoomsAction = { type: 'INITIALIZE'; rooms: string[] };

/** Whether both lists have the same rooms in the same order. */
export const compareRoomsEqual = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((roomId, index) => roomId === b[index]);

/** A list of room IDs that starts empty and is only ever replaced as a whole. */
export const createRoomsAtom = () => {
  const roomsAtom = atom<string[]>([]);
  return atom<string[], [RoomsAction], undefined>(
    (get) => get(roomsAtom),
    (_get, set, { rooms }) => {
      set(roomsAtom, rooms);
    }
  );
};
