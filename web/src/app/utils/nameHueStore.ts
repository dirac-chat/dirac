/*
 * The hues of profile pictures, per account: in memory, and in a small
 * bounded store in localStorage that is read synchronously on first use, so
 * the names of a reload have their colors in the first frame.
 *
 * Keys are the pictures' content addresses (mxc), which change when a
 * picture does. A value is a hue in degrees, or `null` for a picture with no
 * usable color (it is not read again).
 */

/** Most pictures remembered per account; the least recently used go first. */
export const NAME_HUE_STORE_LIMIT = 3000;

const STORE_PREFIX = 'dirac.nameHues.v1:';
const WRITE_DELAY_MS = 2000;

export type NameHue = number | null;

type Store = {
  hues: Map<string, NameHue>;
  listeners: Map<string, Set<() => void>>;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const stores = new Map<string, Store>();

const storeKey = (account: string) => `${STORE_PREFIX}${account}`;

const read = (account: string): Map<string, NameHue> => {
  const hues = new Map<string, NameHue>();
  try {
    const raw = localStorage.getItem(storeKey(account));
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

const storeOf = (account: string): Store => {
  let store = stores.get(account);
  if (!store) {
    store = { hues: read(account), listeners: new Map(), dirty: false };
    stores.set(account, store);
  }
  return store;
};

const write = (account: string, store: Store) => {
  // eslint-disable-next-line no-param-reassign
  store.timer = undefined;
  if (!store.dirty || stores.get(account) !== store) return;
  // eslint-disable-next-line no-param-reassign
  store.dirty = false;
  try {
    localStorage.setItem(storeKey(account), JSON.stringify([...store.hues]));
  } catch {
    // Storage full or unavailable: the hues stay in memory.
  }
};

const scheduleWrite = (account: string, store: Store) => {
  // eslint-disable-next-line no-param-reassign
  store.dirty = true;
  if (store.timer === undefined)
    // eslint-disable-next-line no-param-reassign
    store.timer = setTimeout(() => write(account, store), WRITE_DELAY_MS);
};

/** The hue of the picture `mxc` as `account` knows it; `undefined` when not yet read. */
export const getNameHue = (account: string, mxc: string): NameHue | undefined =>
  storeOf(account).hues.get(mxc);

/** Marks `mxc` as just used, so it is among the last to go. */
export const touchNameHue = (account: string, mxc: string): void => {
  const store = storeOf(account);
  const hue = store.hues.get(mxc);
  if (hue === undefined) return;
  store.hues.delete(mxc);
  store.hues.set(mxc, hue);
  scheduleWrite(account, store);
};

/** Records the hue of the picture `mxc` for `account`. */
export const setNameHue = (account: string, mxc: string, hue: NameHue): void => {
  const store = storeOf(account);
  store.hues.delete(mxc);
  store.hues.set(mxc, hue);
  while (store.hues.size > NAME_HUE_STORE_LIMIT)
    store.hues.delete(store.hues.keys().next().value as string);
  scheduleWrite(account, store);
  store.listeners.get(mxc)?.forEach((listener) => listener());
};

export const subscribeNameHue = (
  account: string,
  mxc: string,
  listener: () => void
): (() => void) => {
  const store = storeOf(account);
  const set = store.listeners.get(mxc) ?? new Set();
  store.listeners.set(mxc, set);
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) store.listeners.delete(mxc);
  };
};

/** Forgets every hue `account` kept, in memory and in storage (at sign-out). */
export const forgetNameHues = (account: string): void => {
  const store = stores.get(account);
  if (store?.timer !== undefined) clearTimeout(store.timer);
  stores.delete(account);
  try {
    localStorage.removeItem(storeKey(account));
  } catch {
    // Nothing to remove.
  }
};

/** Writes what is pending now (tests, and the page being hidden). */
export const flushNameHues = (): void => stores.forEach((store, account) => write(account, store));

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushNameHues);
}
