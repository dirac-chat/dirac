import { OldStore, tidyOld } from './table';

/**
 * The one object in the page's storage that held every setting before there
 * was more than one place for them. The first paint reads the theme from it
 * (`index.html`), other tabs hear of changes through it, and an older
 * version that comes back finds what it knows.
 */
export const OLD_STORE_KEY = 'settings';
/** Where one that cannot be read goes when the first change takes its place. */
export const UNREADABLE_KEY = 'settingsUnreadable';

export type OldStoreRead = {
  old: OldStore;
  /** Nothing was there, or nothing that can be read: it says nothing. */
  unreadable: boolean;
};

const parse = (text: string | null): OldStoreRead => {
  if (text !== null) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return { old: parsed as OldStore, unreadable: false };
      }
    } catch {
      // Damaged: as if nothing were there, until the first change.
    }
  }
  return { old: {}, unreadable: true };
};

/** The page's storage, or undefined where it cannot even be touched. */
export const pageStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/**
 * Forgets the one that could not be read. Whose words are in it cannot be
 * told, so it goes with the first account that signs out.
 */
export const forgetUnreadable = (): void => {
  try {
    pageStorage()?.removeItem(UNREADABLE_KEY);
  } catch {
    // There is no storage to keep it.
  }
};

export const readOldStore = (): OldStoreRead => {
  try {
    return parse(pageStorage()?.getItem(OLD_STORE_KEY) ?? null);
  } catch {
    return parse(null);
  }
};

/**
 * Changes the old store as it is stored now, not as this page read it last:
 * another tab may have changed something else meanwhile. `shown` is what the
 * page goes by, for where there is no storage at all.
 */
export const changeOldStore = (
  change: (old: OldStore) => OldStore,
  shown: OldStore
): { old: OldStore; stored: boolean } => {
  const storage = pageStorage();
  const old = change(tidyOld(storage ? readOldStore().old : shown));
  try {
    const before = storage?.getItem(OLD_STORE_KEY);
    if (before && parse(before).unreadable) storage?.setItem(UNREADABLE_KEY, before);
    storage?.setItem(OLD_STORE_KEY, JSON.stringify(old));
    return { old, stored: storage !== undefined };
  } catch {
    return { old, stored: false };
  }
};
