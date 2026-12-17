import { WritableAtom, atom } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './utils/atomWithLocalStorage';

const SPACE_ROOMS = 'spaceRooms';

// The rooms an account found to be spaces were kept for every account
// before they were kept per account.
try {
  localStorage.removeItem(SPACE_ROOMS);
} catch {
  // Nothing to remove.
}

type SpaceRoomsAction =
  | {
      type: 'PUT';
      roomIds: string[];
    }
  | {
      type: 'DELETE';
      roomIds: string[];
    };

export type SpaceRoomsAtom = WritableAtom<Set<string>, [SpaceRoomsAction], undefined>;

/**
 * The rooms of the account `userId` known to be spaces, from the space
 * hierarchies it loaded: kept per account, and removed with it.
 */
export const makeSpaceRoomsAtom = (userId: string): SpaceRoomsAtom => {
  const baseSpaceRoomsAtom = atomWithLocalStorage<Set<string>>(
    `${SPACE_ROOMS}${userId}`,
    (key) => {
      const arrayValue = getLocalStorageItem<string[]>(key, []);
      return new Set(arrayValue);
    },
    (key, value) => {
      const arrayValue = Array.from(value);
      setLocalStorageItem(key, arrayValue);
    }
  );

  return atom<Set<string>, [SpaceRoomsAction], undefined>(
    (get) => get(baseSpaceRoomsAtom),
    (get, set, action) => {
      const current = get(baseSpaceRoomsAtom);
      const { type, roomIds } = action;

      if (type === 'DELETE' && roomIds.some((roomId) => current.has(roomId))) {
        const next = new Set(current);
        roomIds.forEach((roomId) => next.delete(roomId));
        set(baseSpaceRoomsAtom, next);
        return;
      }
      if (type === 'PUT') {
        const newEntries = roomIds.filter((roomId) => !current.has(roomId));
        if (newEntries.length > 0) {
          const next = new Set(current);
          newEntries.forEach((roomId) => next.add(roomId));
          set(baseSpaceRoomsAtom, next);
        }
      }
    }
  );
};
