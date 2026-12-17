import { WritableAtom, atom } from 'jotai';
import {
  GetLocalStorageItem,
  SetLocalStorageItem,
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from './atomWithLocalStorage';

const defaultGetSet: GetLocalStorageItem<Set<string>> = (key) =>
  new Set(getLocalStorageItem<string[]>(key, []));

const defaultSetSet: SetLocalStorageItem<Set<string>> = (key, value) => {
  setLocalStorageItem(key, Array.from(value));
};

export const makeLocalStorageSetAtom = <Action extends { type: 'PUT' | 'DELETE' }>(
  storeKey: string,
  getId: (action: Action) => string,
  options?: {
    getItem?: GetLocalStorageItem<Set<string>>;
    setItem?: SetLocalStorageItem<Set<string>>;
  }
): WritableAtom<Set<string>, [Action], undefined> => {
  const baseAtom = atomWithLocalStorage<Set<string>>(
    storeKey,
    options?.getItem ?? defaultGetSet,
    options?.setItem ?? defaultSetSet
  );

  return atom<Set<string>, [Action], undefined>(
    (get) => get(baseAtom),
    (get, set, action) => {
      const next = new Set(get(baseAtom));
      const id = getId(action);
      if (action.type === 'DELETE') {
        next.delete(id);
        set(baseAtom, next);
        return;
      }
      if (action.type === 'PUT') {
        next.add(id);
        set(baseAtom, next);
      }
    }
  );
};
