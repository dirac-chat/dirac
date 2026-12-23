import { WritableAtom, atom } from 'jotai';

export type GetLocalStorageItem<T> = (key: string) => T;
export type SetLocalStorageItem<T> = (key: string, value: T) => void;

/**
 * What the storage holds under `key`, or nothing when the key is missing or its
 * text is no value. The value may be of any shape: other versions of the app,
 * and people, write there too.
 */
export const readStored = (key: string): { value: unknown } | undefined => {
  const text = localStorage.getItem(key) ?? '';
  try {
    // Storing `undefined` leaves its name, which is not JSON.
    return { value: text === 'undefined' ? undefined : JSON.parse(text) };
  } catch {
    return undefined;
  }
};

export const getLocalStorageItem = <T>(key: string, defaultValue: T): T => {
  const stored = readStored(key);
  return stored ? (stored.value as T) : defaultValue;
};

export const setLocalStorageItem = <T>(key: string, value: T): void => {
  localStorage.setItem(key, String(JSON.stringify(value)));
};

type OtherTabs = {
  /** How often each key was changed there. */
  changes: ReadonlyMap<string, number>;
  /** How often this page was without a listener, and what changed is not known. */
  gaps: number;
  /** Whether this page has listened before. */
  listened: boolean;
};

let hearingOtherTab = false;

/**
 * Whether the change that subscribers are being told of comes from another tab,
 * and not from what was done in this one.
 */
export const changedInOtherTab = (): boolean => hearingOtherTab;

/**
 * Whether the event is of a storage cleared as a whole. The desktop app tells
 * of that key by key, once nothing is left.
 */
const isClear = ({ key, newValue }: StorageEvent): boolean =>
  key === null || (newValue === null && localStorage.length === 0);

/**
 * What other tabs changed in the storage. All stored values share it, so while
 * a page shows any of them (the app always shows its settings) it also hears
 * of changes to those it does not show, which are then read again before they
 * are next shown or changed.
 */
const otherTabsAtom = atom<OtherTabs>({ changes: new Map(), gaps: 0, listened: false });
otherTabsAtom.onMount = (setOtherTabs) => {
  const hear = (update: (before: OtherTabs) => OtherTabs) => {
    hearingOtherTab = true;
    try {
      setOtherTabs(update);
    } finally {
      hearingOtherTab = false;
    }
  };
  hear((before) => ({
    ...before,
    gaps: before.listened ? before.gaps + 1 : before.gaps,
    listened: true,
  }));

  const onStorage = (event: StorageEvent) => {
    const { key } = event;
    // Nobody chose the defaults by clearing the storage: every tab goes on with
    // what it has, and writes none of it back.
    if (key === null || isClear(event)) return;
    hear((before) => ({
      ...before,
      changes: new Map(before.changes).set(key, (before.changes.get(key) ?? 0) + 1),
    }));
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
};
const gapsAtom = atom((get) => get(otherTabsAtom).gaps);

/** A value as this tab has it, and what it knew of the other tabs then. */
type Held<T> = {
  value: T;
  changes: number;
  gaps: number;
  /** What the storage held on to when it refused this value. */
  refusedFor?: string | null;
};

/**
 * A value kept in the browser's storage. It is read when the atom is made, and
 * again only after another tab changed it. What cannot be read then leaves the
 * value as it was.
 */
export const atomWithLocalStorage = <T>(
  key: string,
  getItem: GetLocalStorageItem<T>,
  setItem: SetLocalStorageItem<T>
): WritableAtom<T, [T], undefined> => {
  const first = getItem(key);
  // One object for each store, changed in place: `writesAtom` and the two
  // atoms of the other tabs say when to look at it again.
  const heldAtom = atom((): Held<T> => ({ value: first, changes: 0, gaps: 0 }));
  const writesAtom = atom(0);
  const changesAtom = atom((get) => get(otherTabsAtom).changes.get(key) ?? 0);

  /** Whether the storage may hold a newer value than the one held. */
  const isOutdated = (held: Held<T>, changes: number, gaps: number): boolean => {
    if (held.changes !== changes) return true;
    if (held.gaps === gaps) return false;
    const text = localStorage.getItem(key);
    return text !== null && text !== held.refusedFor;
  };

  return atom<T, [T], undefined>(
    (get) => {
      get(writesAtom);
      const held = get(heldAtom);
      const changes = get(changesAtom);
      const gaps = get(gapsAtom);
      try {
        if (isOutdated(held, changes, gaps)) {
          held.value = getItem(key);
          held.refusedFor = undefined;
        }
      } catch {
        // Unreadable: the last value stays until the next change.
      }
      held.changes = changes;
      held.gaps = gaps;
      return held.value;
    },
    (get, set, value) => {
      const held = get(heldAtom);
      held.value = value;
      held.changes = get(changesAtom);
      held.gaps = get(gapsAtom);
      held.refusedFor = undefined;
      set(writesAtom, (writes) => writes + 1);
      try {
        setItem(key, value);
      } catch (error) {
        held.refusedFor = localStorage.getItem(key);
        throw error;
      }
    }
  );
};
