// Browser storage and messaging the web host needs, kept in JavaScript
// because these APIs are callback based and awkward to drive from Rust.

const DATABASE = 'dirac-app';
const STORE = 'values';

function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, run) {
  const database = await open();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export async function kvGet(key) {
  const value = await withStore('readonly', (store) => store.get(key));
  return value === undefined ? null : value;
}

export async function kvSet(key, value) {
  await withStore('readwrite', (store) => store.put(value, key));
}

export async function kvRemove(key) {
  await withStore('readwrite', (store) => store.delete(key));
}

// Deletes every database whose name starts with the prefix. A database that
// is still open is deleted by the browser once its last connection closes.
export async function deleteDatabases(prefix) {
  const databases = await indexedDB.databases();
  await Promise.all(
    databases
      .filter((database) => database.name && database.name.startsWith(prefix))
      .map(
        (database) =>
          new Promise((resolve) => {
            const request = indexedDB.deleteDatabase(database.name);
            request.onsuccess = () => resolve();
            request.onerror = () => resolve();
            request.onblocked = () => resolve();
          })
      )
  );
}

// Media sessions, in the store the service worker reads them from. The names
// here are the service worker's; see `web/src/sw.ts`.
const MEDIA_DATABASE = 'dirac-sw';
const MEDIA_STORE = 'media_sessions';

function openMedia() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(MEDIA_DATABASE, 2);
    request.onupgradeneeded = () => {
      const database = request.result;
      Array.from(database.objectStoreNames).forEach((name) => database.deleteObjectStore(name));
      database.createObjectStore(MEDIA_STORE, { keyPath: 'slot' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withMediaStore(run) {
  const database = await openMedia();
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(MEDIA_STORE, 'readwrite');
      run(transaction.objectStore(MEDIA_STORE));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

export async function mediaSessionSet(slot, baseUrl, accessToken) {
  await withMediaStore((store) => store.put({ slot, baseUrl, accessToken, updatedAt: Date.now() }));
}

export async function mediaSessionRemove(slot) {
  await withMediaStore((store) => store.delete(slot));
}

// The bus the hub worker and the account workers talk over.
export function openBus(name, onMessage) {
  const channel = new BroadcastChannel(name);
  channel.onmessage = (event) => onMessage(event.data);
  return channel;
}

export function postBus(channel, message) {
  channel.postMessage(message);
}
