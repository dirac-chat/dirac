/**
 * A second copy of each account's last address in the Android app, in
 * IndexedDB. The WebView writes `localStorage` to disk seconds after the
 * page did, and Android may end the app's process before that: the next start
 * then opened the room before the last one, as one a notification had opened
 * much earlier. IndexedDB writes at once.
 */
import { isTauriApp } from '../utils/desktop';
import { isAndroid } from '../utils/user-agent';

const DB = 'dirac-last-path';
const STORE = 'paths';
/** A start waits no longer for the copy than this. */
const PATIENCE_MS = 1_000;

const copies = (): boolean => typeof window !== 'undefined' && isTauriApp() && isAndroid();

let opened: Promise<IDBDatabase> | undefined;
const open = (): Promise<IDBDatabase> => {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  opened.catch(() => {
    opened = undefined;
  });
  return opened;
};

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('the last address was not copied:', error);
};

/** Copies what `localStorage` now holds under `key`: nothing, if it holds nothing. */
export const copyLastPath = (key: string, stored: string | null): void => {
  if (!copies()) return;
  open()
    .then((db) => {
      const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
      if (stored === null) store.delete(key);
      else store.put(stored, key);
    })
    .catch(failed);
};

const readCopies = async (): Promise<[string, string][]> => {
  const db = await open();
  const store = db.transaction(STORE).objectStore(STORE);
  const all = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const [keys, values] = await Promise.all([all(store.getAllKeys()), all(store.getAll())]);
  return keys.map((key, at) => [String(key), String(values[at])]);
};

/**
 * Puts the copies into `localStorage`, before anything reads an address
 * there: each is the last one the page wrote, also when the WebView lost it.
 */
export const restoreLastPaths = async (): Promise<void> => {
  if (!copies()) return;
  try {
    const late = new Promise<[string, string][]>((resolve) => {
      setTimeout(resolve, PATIENCE_MS, []);
    });
    (await Promise.race([readCopies(), late])).forEach(([key, stored]) => {
      if (localStorage.getItem(key) !== stored) localStorage.setItem(key, stored);
    });
  } catch (error) {
    failed(error);
  }
};
