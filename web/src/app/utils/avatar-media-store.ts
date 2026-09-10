// Preview-only persistent storage. The epoch and media are read/written in the
// same transaction: a clear in another tab cannot be undone by a late download.
export const AVATAR_ENTRY_BYTES = 2 * 1024 * 1024;
export const AVATAR_TOTAL_BYTES = 32 * 1024 * 1024;
type RecordValue = { blob: Blob; bytes: number; lastUsed: number };
let database: Promise<IDBDatabase> | undefined;
const open = (): Promise<IDBDatabase> => {
  if (database) return database;
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open('dirac-avatar-media', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('media').createIndex('lastUsed', 'lastUsed');
      request.result.createObjectStore('meta');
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

export const readAvatarMedia = async (key: string): Promise<{ blob?: Blob; epoch?: number }> => {
  try {
    const db = await open();
    return await new Promise((resolve, reject) => {
      // Touch in the same transaction as the read. Never write a stale captured
      // record back after clear/eviction in a later transaction.
      const tx = db.transaction(['media', 'meta'], 'readwrite');
      const media = tx.objectStore('media');
      const epoch = tx.objectStore('meta').get('epoch');
      const request = media.get(key);
      let blob: Blob | undefined;
      request.onsuccess = () => {
        const record: RecordValue | undefined = request.result;
        blob = record?.blob;
        if (record && Date.now() - record.lastUsed >= 60 * 60 * 1000)
          media.put({ ...record, lastUsed: Date.now() }, key);
      };
      tx.oncomplete = () => resolve({ blob, epoch: epoch.result ?? 0 });
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return {};
  }
};

export const writeAvatarMedia = async (key: string, blob: Blob, epoch?: number): Promise<void> => {
  if (epoch === undefined || blob.size > AVATAR_ENTRY_BYTES) return;
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['media', 'meta'], 'readwrite');
      const media = tx.objectStore('media');
      const current = tx.objectStore('meta').get('epoch');
      current.onsuccess = () => {
        if ((current.result ?? 0) !== epoch) return;
        const records: { key: IDBValidKey; bytes: number }[] = [];
        let total = blob.size;
        const cursor = media.index('lastUsed').openCursor();
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (entry) {
            if (entry.primaryKey !== key) {
              records.push({ key: entry.primaryKey, bytes: entry.value.bytes });
              total += entry.value.bytes;
            }
            entry.continue();
            return;
          }
          records.forEach((record) => {
            if (total > AVATAR_TOTAL_BYTES) {
              media.delete(record.key);
              total -= record.bytes;
            }
          });
          media.put({ blob, bytes: blob.size, lastUsed: Date.now() }, key);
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
      const tx = db.transaction('media', 'readwrite');
      tx.objectStore('media').delete(key);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* Best effort. */
  }
};

export const clearAvatarMediaStore = async (): Promise<void> => {
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['media', 'meta'], 'readwrite');
      const meta = tx.objectStore('meta');
      const request = meta.get('epoch');
      request.onsuccess = () => meta.put((request.result ?? 0) + 1, 'epoch');
      tx.objectStore('media').clear();
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* Unavailable storage must not prevent logout. */
  }
};
