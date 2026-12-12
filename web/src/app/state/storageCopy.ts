/**
 * A second copy of `localStorage` in the Android app, in IndexedDB. The
 * WebView writes `localStorage` to disk seconds after the page changed it,
 * and Android may end the app's process before that: a setting just changed,
 * a draft or the room just opened was then lost. IndexedDB writes at once.
 *
 * Every change is counted, and the count is kept on both sides with what it
 * counts. A start that finds a higher count in the copy knows that the
 * WebView lost changes, and puts the copy back.
 */
import { isTauri } from '@tauri-apps/api/core';
import { isAndroid } from '../utils/user-agent';

const DB = 'dirac-storage-copy';
const STORE = 'values';
const COUNTS = 'counts';
/** The key of the count, here and in the copy. */
const COUNT = 'dirac.storage.count';
/** A start waits no longer for the copy than this. */
const PATIENCE_MS = 1_000;

type Copy = { count: number; values: [string, string][] };

const warn = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.warn('the stored settings were not copied:', error);
};

let opened: Promise<IDBDatabase> | undefined;
const open = (): Promise<IDBDatabase> => {
  if (opened) return opened;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE);
      request.result.createObjectStore(COUNTS);
    };
    request.onsuccess = () => {
      const db = request.result;
      const closed = () => {
        opened = undefined;
      };
      db.onversionchange = () => {
        db.close();
        closed();
      };
      db.onclose = closed;
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
  opened = opening;
  opening.catch(() => {
    opened = undefined;
  });
  return opening;
};

const answer = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const readCopy = async (): Promise<Copy> => {
  const read = (await open()).transaction([STORE, COUNTS]);
  const values = read.objectStore(STORE);
  const [count, keys, all] = await Promise.all([
    answer(read.objectStore(COUNTS).get(COUNT)),
    answer(values.getAllKeys()),
    answer(values.getAll()),
  ]);
  return {
    count: typeof count === 'number' ? count : 0,
    values: keys.map((key, at) => [String(key), String(all[at])]),
  };
};

/** Writes `changes` (null for a removed key) and the count, all or nothing. */
const writeCopy = async (
  changes: [string, string | null][],
  count: number,
  whole: boolean
): Promise<void> => {
  const write = (await open()).transaction([STORE, COUNTS], 'readwrite');
  const done = new Promise<void>((resolve, reject) => {
    write.oncomplete = () => resolve();
    write.onabort = () => reject(write.error);
    write.onerror = () => reject(write.error);
  });
  const values = write.objectStore(STORE);
  if (whole) values.clear();
  changes.forEach(([key, value]) => {
    if (value === null) values.delete(key);
    else values.put(value, key);
  });
  write.objectStore(COUNTS).put(count, COUNT);
  await done;
};

/**
 * Copies every change of `storage` from here on, and checks what the last
 * run left. Resolves once the app can start: with `true` when changes were
 * put back, which modules that read `storage` while they loaded have missed.
 */
export const copyStorage = (storage: Storage, patience = PATIENCE_MS): Promise<boolean> => {
  const kind = Object.getPrototypeOf(storage) as Storage;
  const { setItem, removeItem, clear } = kind;
  const keys = () => Object.keys(storage).filter((key) => key !== COUNT);

  const changed = new Set<string>();
  let everything = false;
  // Not known until the copy was read: changes wait for it, and count then.
  let count: number | undefined;
  let writing = false;

  const keepCount = (): boolean => {
    try {
      setItem.call(storage, COUNT, String(count));
      return true;
    } catch {
      return false;
    }
  };

  const flush = async () => {
    if (writing || count === undefined) return;
    writing = true;
    try {
      while (everything || changed.size > 0) {
        const whole = everything;
        const changes = (whole ? keys() : Array.from(changed)).map(
          (key): [string, string | null] => [key, storage.getItem(key)]
        );
        changed.clear();
        everything = false;
        // One after another: the changes that come meanwhile go together.
        // eslint-disable-next-line no-await-in-loop
        await writeCopy(changes, count, whole);
      }
    } catch (error) {
      // What failed goes with the next change.
      everything = true;
      warn(error);
    } finally {
      writing = false;
    }
  };

  /** One key changed, or all of them (`null`). */
  const note = (key: string | null) => {
    if (key === COUNT) return;
    if (key === null) everything = true;
    else changed.add(key);
    if (count === undefined) return;
    count += 1;
    keepCount();
    flush();
  };

  // `localStorage` takes no methods of its own: they would be stored.
  kind.setItem = function setAndCopy(key: string, value: string) {
    setItem.call(this, key, value);
    if (this === storage) note(String(key));
  };
  kind.removeItem = function removeAndCopy(key: string) {
    removeItem.call(this, key);
    if (this === storage) note(String(key));
  };
  kind.clear = function clearAndCopy() {
    clear.call(this);
    if (this === storage) note(null);
  };
  // What another frame of the app changed, such as a call's.
  window.addEventListener('storage', (event) => {
    if (event.storageArea === storage) note(event.key);
  });

  const before = Number(storage.getItem(COUNT)) || 0;
  let started = false;

  const take = (copy: Copy): boolean => {
    let restored = false;
    if (copy.count > before && !started) {
      count = copy.count;
      const kept = new Set(copy.values.map(([key]) => key));
      keys()
        .filter((key) => !kept.has(key))
        .forEach((key) => removeItem.call(storage, key));
      copy.values.forEach(([key, value]) => setItem.call(storage, key, value));
      changed.clear();
      everything = false;
      // Without the count the next start would find the same again.
      restored = keepCount();
    } else {
      if (copy.count !== before) everything = true;
      count = Math.max(copy.count, before);
      if (everything || changed.size > 0 || count === 0) {
        everything ||= count === 0;
        count += 1;
        keepCount();
      }
      flush();
    }
    return restored;
  };

  const checked = readCopy()
    .then(take)
    .catch((error) => {
      warn(error);
      if (count === undefined) {
        count = before;
        everything = true;
      }
      return false;
    });
  const late = new Promise<boolean>((resolve) => {
    setTimeout(resolve, patience, false);
  });
  return Promise.race([checked, late]).then((restored) => {
    // The app runs on what it found: a copy read later is replaced.
    started = true;
    return restored;
  });
};

const copies = (): boolean => typeof window !== 'undefined' && isTauri() && isAndroid();

const start = (): Promise<boolean> | undefined => {
  if (!copies()) return undefined;
  try {
    return copyStorage(window.localStorage);
  } catch (error) {
    warn(error);
    return undefined;
  }
};

/** Started when this module loads, before the app's others do. */
const ready = start();

/**
 * Mounts the app once what is stored is whole: at once everywhere but in the
 * Android app, and there after a reload when the WebView had lost changes.
 */
export const whenStorageIsWhole = (mount: () => void): void => {
  if (!ready) {
    mount();
    return;
  }
  ready.then((restored) => {
    if (restored) window.location.reload();
    else mount();
  });
};
