import {
  isSignInRetired,
  onListedSignIns,
  onSignInRecovered,
  onSignInsChanged,
  signInEndedOnDevice,
} from '../state/signIns';

/*
 * The hues of profile pictures, per sign-in (`AccountSummary.signIn`): in
 * memory, and in a small bounded store in localStorage that is read
 * synchronously on first use, so the names of a reload have their colors in
 * the first frame. A sign-in that ended keeps nothing: its hues go in every
 * tab, and no tab writes them down again.
 *
 * Keys are the pictures' content addresses (mxc), which change when a
 * picture does. A value is a hue in degrees, or `null` for a picture with no
 * usable color (it is not read again).
 */

/** Most pictures remembered per sign-in; the least recently used go first. */
export const NAME_HUE_STORE_LIMIT = 3000;

const STORE_PREFIX = 'dirac.nameHues.v2:';
/** Where hues were kept per user before they were kept per sign-in. */
const OLD_STORE_PREFIX = 'dirac.nameHues.v1:';
const WRITE_DELAY_MS = 2000;

export type NameHue = number | null;

type Store = {
  hues: Map<string, NameHue>;
  listeners: Map<string, Set<() => void>>;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const stores = new Map<string, Store>();

const storeKey = (signIn: string) => `${STORE_PREFIX}${signIn}`;

const read = (signIn: string): Map<string, NameHue> => {
  const hues = new Map<string, NameHue>();
  try {
    const raw = localStorage.getItem(storeKey(signIn));
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    if (Array.isArray(parsed)) {
      parsed.forEach((entry) => {
        if (
          Array.isArray(entry) &&
          typeof entry[0] === 'string' &&
          (entry[1] === null || (typeof entry[1] === 'number' && Number.isFinite(entry[1])))
        )
          hues.set(entry[0], entry[1]);
      });
    }
  } catch {
    // An unreadable store is an empty one.
  }
  while (hues.size > NAME_HUE_STORE_LIMIT) hues.delete(hues.keys().next().value as string);
  return hues;
};

const storeOf = (signIn: string): Store => {
  let store = stores.get(signIn);
  if (!store) {
    store = { hues: read(signIn), listeners: new Map(), dirty: false };
    stores.set(signIn, store);
  }
  return store;
};

const write = (signIn: string, store: Store) => {
  // eslint-disable-next-line no-param-reassign
  store.timer = undefined;
  if (!store.dirty || stores.get(signIn) !== store) return;
  // Ended, maybe in another tab that has removed the stored hues already.
  if (signInEndedOnDevice(signIn)) {
    stores.delete(signIn);
    return;
  }
  // eslint-disable-next-line no-param-reassign
  store.dirty = false;
  try {
    localStorage.setItem(storeKey(signIn), JSON.stringify([...store.hues]));
  } catch {
    // Storage full or unavailable: the hues stay in memory.
  }
};

const scheduleWrite = (signIn: string, store: Store) => {
  // eslint-disable-next-line no-param-reassign
  store.dirty = true;
  if (store.timer === undefined)
    // eslint-disable-next-line no-param-reassign
    store.timer = setTimeout(() => write(signIn, store), WRITE_DELAY_MS);
};

/** The hue of the picture `mxc` as `signIn` knows it; `undefined` when not yet read. */
export const getNameHue = (signIn: string, mxc: string): NameHue | undefined =>
  storeOf(signIn).hues.get(mxc);

/** Marks `mxc` as just used, so it is among the last to go. */
export const touchNameHue = (signIn: string, mxc: string): void => {
  if (isSignInRetired(signIn)) return;
  const store = storeOf(signIn);
  const hue = store.hues.get(mxc);
  if (hue === undefined) return;
  store.hues.delete(mxc);
  store.hues.set(mxc, hue);
  scheduleWrite(signIn, store);
};

/** Records the hue of the picture `mxc` for `signIn`. */
export const setNameHue = (signIn: string, mxc: string, hue: NameHue): void => {
  // A picture read after its sign-in ended keeps nothing.
  if (isSignInRetired(signIn)) return;
  const store = storeOf(signIn);
  store.hues.delete(mxc);
  store.hues.set(mxc, hue);
  while (store.hues.size > NAME_HUE_STORE_LIMIT)
    store.hues.delete(store.hues.keys().next().value as string);
  scheduleWrite(signIn, store);
  store.listeners.get(mxc)?.forEach((listener) => listener());
};

export const subscribeNameHue = (
  signIn: string,
  mxc: string,
  listener: () => void
): (() => void) => {
  const store = storeOf(signIn);
  const set = store.listeners.get(mxc) ?? new Set();
  store.listeners.set(mxc, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) store.listeners.delete(mxc);
  };
};

/** Forgets every hue `signIn` kept, in memory and in storage (at sign-out). */
export const forgetNameHues = (signIn: string): void => {
  const store = stores.get(signIn);
  if (store?.timer !== undefined) clearTimeout(store.timer);
  stores.delete(signIn);
  try {
    localStorage.removeItem(storeKey(signIn));
  } catch {
    // Nothing to remove.
  }
};

/** Writes what is pending now (tests, and the page being hidden). */
export const flushNameHues = (): void => stores.forEach((store, signIn) => write(signIn, store));

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushNameHues);
}

onSignInRecovered(({ signIn, previous }) => {
  const replacement = storeOf(signIn);
  const hues = new Map<string, NameHue>();
  [...previous].reverse().forEach((old) => {
    (stores.get(old)?.hues ?? read(old)).forEach((hue, picture) => hues.set(picture, hue));
  });
  replacement.hues.forEach((hue, picture) => hues.set(picture, hue));
  while (hues.size > NAME_HUE_STORE_LIMIT) hues.delete(hues.keys().next().value as string);
  if (!hues.size) return;
  replacement.hues = hues;
  replacement.dirty = true;
  write(signIn, replacement);
});

// A sign-in that ended takes its hues with it, in every tab, whichever
// ended it.
onSignInsChanged(({ ended }) =>
  ended.forEach(({ signIn }) => {
    if (signIn !== undefined) forgetNameHues(signIn);
  })
);

// Hues of a sign-in the account list no longer holds go, also those of one
// that ended while no page was open to see it end.
onListedSignIns((listed) => {
  try {
    const gone: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(STORE_PREFIX) && !listed.has(key.slice(STORE_PREFIX.length)))
        gone.push(key.slice(STORE_PREFIX.length));
    }
    gone.forEach(forgetNameHues);
  } catch {
    // Nothing to remove.
  }
});

// Hues kept per user, before they were kept per sign-in, belong to no
// sign-in they can be told apart for.
try {
  const old: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(OLD_STORE_PREFIX)) old.push(key);
  }
  old.forEach((key) => localStorage.removeItem(key));
} catch {
  // Nothing to remove.
}
