import { pageKeptByBackend } from '../../backend/pageStorage';

// Preview-only persistent storage. The epoch and media are read/written in the
// same transaction: a clear in another tab cannot be undone by a late download.
//
// A record in `media` holds a file and is written once, when it is downloaded:
// WebKit cannot read a stored file again, until the browser restarts, once the
// record holding it was rewritten. When a preview was used since is kept in
// `used`, by key; a record's own `lastUsed` is when it was written.
export const AVATAR_ENTRY_BYTES = 2 * 1024 * 1024;
export const AVATAR_TOTAL_BYTES = 32 * 1024 * 1024;
/**
 * Moving banners are larger, and have room of their own: they never take that
 * of the pictures.
 */
const MOVING_ENTRY_BYTES = 10 * 1024 * 1024;
const MOVING_TOTAL_BYTES = 40 * 1024 * 1024;
const isMovingBanner = (key: IDBValidKey) => String(key).endsWith('"banner","moving"]');
type RecordValue = { blob: Blob; bytes: number; lastUsed: number };
const lastUse = (record: { lastUsed: number }, used: unknown) =>
  Math.max(record.lastUsed, typeof used === 'number' ? used : 0);
let database: Promise<IDBDatabase> | undefined;
const open = (): Promise<IDBDatabase> => {
  // In the desktop app the webview's databases are files in the clear: the
  // pictures stay in memory, and the backend's media store keeps the files.
  if (pageKeptByBackend()) return Promise.reject(new Error('Kept in memory only'));
  if (database) return database;
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open('dirac-avatar-media', 2);
    request.onupgradeneeded = (event) => {
      // Version 1 (released) is kept as it is: its records are read as they are.
      if (event.oldVersion < 1) {
        request.result.createObjectStore('media').createIndex('lastUsed', 'lastUsed');
        request.result.createObjectStore('meta');
      }
      if (event.oldVersion < 2) request.result.createObjectStore('used');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Avatar storage blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      db.onclose = () => {
        database = undefined;
      };
      resolve(db);
    };
  });
  database.catch(() => {
    database = undefined;
  });
  return database;
};

/** How long a browser's store may take to answer before a picture is downloaded instead. */
const READ_WAIT_MS = 3_000;

const readKept = async (key: string): Promise<{ blob?: Blob; epoch?: number }> => {
  try {
    const db = await open();
    return await new Promise((resolve, reject) => {
      // Touch in the same transaction as the read. Never write a stale captured
      // record back after clear/eviction in a later transaction.
      const tx = db.transaction(['media', 'meta', 'used'], 'readwrite');
      const used = tx.objectStore('used');
      const epoch = tx.objectStore('meta').get('epoch');
      const request = tx.objectStore('media').get(key);
      const touched = used.get(key);
      let blob: Blob | undefined;
      touched.onsuccess = () => {
        const record: RecordValue | undefined = request.result;
        blob = record?.blob;
        if (record && Date.now() - lastUse(record, touched.result) >= 60 * 60 * 1000)
          used.put(Date.now(), key);
      };
      tx.oncomplete = () => resolve({ blob, epoch: epoch.result ?? 0 });
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return {};
  }
};

/** When the store last answered a read: they go one after the other, and one may stand in line. */
let answeredAt = 0;
/** A read the store has not answered in time: until it does, no other waits for it. */
let unanswered: Promise<unknown> | undefined;

/** The saved picture, if any, and the epoch to save one under; neither where the store is silent. */
export const readAvatarMedia = async (key: string): Promise<{ blob?: Blob; epoch?: number }> => {
  if (unanswered) return {};
  const asked = performance.now();
  const read = readKept(key).then((answer) => {
    answeredAt = performance.now();
    return answer;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<Record<string, never>>((resolve) => {
    const wait = (ms: number) => {
      timer = setTimeout(() => {
        const left = Math.max(asked, answeredAt) + READ_WAIT_MS - performance.now();
        if (left > 0) {
          wait(left);
          return;
        }
        unanswered = read.then(() => {
          unanswered = undefined;
        });
        resolve({});
      }, ms);
    };
    wait(READ_WAIT_MS);
  });
  const answer = await Promise.race([read, silence]);
  clearTimeout(timer);
  return answer;
};

export const writeAvatarMedia = async (key: string, blob: Blob, epoch?: number): Promise<void> => {
  const moving = isMovingBanner(key);
  if (epoch === undefined || blob.size > (moving ? MOVING_ENTRY_BYTES : AVATAR_ENTRY_BYTES)) return;
  const most = moving ? MOVING_TOTAL_BYTES : AVATAR_TOTAL_BYTES;
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['media', 'meta', 'used'], 'readwrite');
      const media = tx.objectStore('media');
      const used = tx.objectStore('used');
      const current = tx.objectStore('meta').get('epoch');
      current.onsuccess = () => {
        if ((current.result ?? 0) !== epoch) return;
        const usedKeys = used.getAllKeys();
        const usedTimes = used.getAll();
        const records: { key: IDBValidKey; bytes: number; lastUsed: number }[] = [];
        let total = blob.size;
        const cursor = media.index('lastUsed').openCursor();
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (entry) {
            if (entry.primaryKey !== key && isMovingBanner(entry.primaryKey) === moving) {
              records.push({
                key: entry.primaryKey,
                bytes: entry.value.bytes,
                lastUsed: entry.value.lastUsed,
              });
              total += entry.value.bytes;
            }
            entry.continue();
            return;
          }
          // Read before the cursor's first answer: requests answer in order.
          const usedAt = new Map(
            usedKeys.result.map((usedKey, index) => [usedKey, usedTimes.result[index]])
          );
          records
            .map((record) => ({ ...record, lastUsed: lastUse(record, usedAt.get(record.key)) }))
            .sort((a, b) => a.lastUsed - b.lastUsed)
            .forEach((record) => {
              if (total > most) {
                media.delete(record.key);
                used.delete(record.key);
                total -= record.bytes;
              }
            });
          // A new file under the key, not the stored one written again.
          media.put({ blob, bytes: blob.size, lastUsed: Date.now() }, key);
          used.delete(key);
        };
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* Storage is an optional tier. */
  }
};

export const removeAvatarMedia = async (key: string): Promise<void> => {
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['media', 'used'], 'readwrite');
      tx.objectStore('media').delete(key);
      tx.objectStore('used').delete(key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* Best effort. */
  }
};

/**
 * Deletes every saved picture whose key `keep` refuses (those of sign-ins no
 * longer on the device). Answers how many went.
 */
export const sweepAvatarMedia = async (keep: (key: string) => boolean): Promise<number> => {
  try {
    const db = await open();
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(['media', 'used'], 'readwrite');
      const media = tx.objectStore('media');
      const used = tx.objectStore('used');
      let removed = 0;
      const request = media.openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const key = String(cursor.key);
        if (!keep(key)) {
          media.delete(cursor.key);
          used.delete(cursor.key);
          removed += 1;
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve(removed);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return 0;
  }
};

/**
 * Deletes every saved picture. Fails when the page's store could not be
 * cleared, for the caller to try again later; none is kept by the page in
 * the desktop app, where nothing is to clear.
 */
export const clearAvatarMediaStore = async (): Promise<void> => {
  if (pageKeptByBackend()) return;
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['media', 'meta', 'used'], 'readwrite');
    const meta = tx.objectStore('meta');
    const request = meta.get('epoch');
    request.onsuccess = () => meta.put((request.result ?? 0) + 1, 'epoch');
    tx.objectStore('media').clear();
    tx.objectStore('used').clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
};
