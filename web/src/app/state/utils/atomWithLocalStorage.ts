import { WritableAtom, atom } from 'jotai';

export type GetLocalStorageItem<T> = (key: string) => T;
export type SetLocalStorageItem<T> = (key: string, value: T) => void;

/** The value stored under `key`; the default when there is none or it cannot be read. */
export const getLocalStorageItem = <T>(key: string, defaultValue: T): T => {
  const text = localStorage.getItem(key);
  if (text === null) return defaultValue;
  // What storing `undefined` leaves, which JSON has no word for.
  if (text === 'undefined') return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return defaultValue;
  }
};

export const setLocalStorageItem = <T>(key: string, value: T): void => {
  localStorage.setItem(key, String(JSON.stringify(value)));
};

type OtherTabsChanges = {
  /** How often each key was changed. */
  byKey: ReadonlyMap<string, number>;
  /** How often any key may have been: the storage was cleared, or nobody listened. */
  toAll: number;
  /** Whether this page has listened before. */
  listened: boolean;
};

/**
 * What other tabs changed in the storage. All stored values share it, so while
 * a page shows any of them (the app always shows its settings) it also hears
 * of changes to those it does not show, which are then read again before they
 * are next shown or changed.
 */
const otherTabsChangesAtom = atom<OtherTabsChanges>({
  byKey: new Map(),
  toAll: 0,
  listened: false,
});
otherTabsChangesAtom.onMount = (setChanges) => {
  const changeAll = (changes: OtherTabsChanges) => ({ ...changes, toAll: changes.toAll + 1 });
  // What changed since this page last listened is not known.
  setChanges((changes) => (changes.listened ? changeAll(changes) : { ...changes, listened: true }));

  const onStorage = ({ key }: StorageEvent) =>
    setChanges((changes) => {
      if (key === null) return changeAll(changes);
      const byKey = new Map(changes.byKey);
      return { ...changes, byKey: byKey.set(key, (byKey.get(key) ?? 0) + 1) };
    });
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
};

/**
 * A value kept in the browser's storage. It is read when the atom is made, and
 * again only after another tab changed it.
 */
export const atomWithLocalStorage = <T>(
  key: string,
  getItem: GetLocalStorageItem<T>,
  setItem: SetLocalStorageItem<T>
): WritableAtom<T, [T], undefined> => {
  /** Grows with every change another tab made to this key. */
  const changeAtom = atom((get) => {
    const { byKey, toAll } = get(otherTabsChangesAtom);
    return toAll + (byKey.get(key) ?? 0);
  });
  /** The value as this tab has it, and the last change it came after. */
  const ownAtom = atom({ value: getItem(key), change: 0 });

  return atom<T, [T], undefined>(
    (get) => {
      const own = get(ownAtom);
      return own.change === get(changeAtom) ? own.value : getItem(key);
    },
    (get, set, value) => {
      set(ownAtom, { value, change: get(changeAtom) });
      setItem(key, value);
    }
  );
};
