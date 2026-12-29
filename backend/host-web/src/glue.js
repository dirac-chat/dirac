// Browser storage and messaging the web host needs, kept in JavaScript
// because these APIs are callback based and awkward to drive from Rust.

const DATABASE = 'dirac-app';
const STORE = 'values';

async function open() {
  try {
    return await new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    throw new Error('IndexedDB is unavailable', { cause: error });
  }
}

async function withStore(mode, run, options) {
  const database = await open();
  try {
    return await new Promise((resolve, reject) => {
      // A write is on disk before it counts as done: the registry and each
      // sign-in's session decide what the next start does, also after a
      // crash or a power loss.
      const transaction = database.transaction(
        STORE,
        mode,
        mode === 'readwrite' ? { durability: 'strict', ...options } : options
      );
      const request = run(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    database.close();
  }
}

export async function kvGet(key) {
  const value = await withStore('readonly', (store) => store.get(key));
  return value === undefined ? null : value;
}

const SESSION = 'session/';
const ROOT = '.dirac-search';
const LOCK = 'dirac-search-index:';
const KEY = 'search-key/';
const DELETING = 'search-deleting/';
const OLD_CLEANUP = 'search-cleanup/';
const ABANDONED = 'search-abandoned-slot/';
const OLD_SLOT = 'search-deleting-slot/';

const hex = (text) =>
  Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('');

// Matches dirac_index::web_directory. A legacy session has no named stores.
function sessionDirectory(slot, session) {
  if (typeof session !== 'string') return undefined;
  try {
    const { stores: sdkStores, recovered_search: recovered } = JSON.parse(session);
    const stores = recovered ? recovered.stores : sdkStores;
    return typeof stores === 'string'
      ? `${ROOT}/~${hex(slot)}.${hex(stores)}`
      : `${ROOT}/${slot}`;
  } catch {
    return undefined;
  }
}

export async function kvSet(key, value) {
  const slot = key.startsWith(SESSION) && key.slice(SESSION.length);
  if (!slot) {
    await withStore('readwrite', (store) => store.put(value, key));
    return;
  }
  const dir = sessionDirectory(slot, value);
  let retired;
  await withStore('readwrite', (store) => {
    const read = store.get(key);
    read.onsuccess = () => {
      const previous = sessionDirectory(slot, read.result);
      if (previous && previous !== dir) {
        retired = previous;
        store.put('1', DELETING + retired);
        store.delete(KEY + retired);
      }
      // A new sign-in has a random named store location. A restored session
      // without a key must first purge its old plaintext index in the worker.
      const recovered = dir && JSON.parse(value).recovered_search;
      if (dir && !recovered && dir !== previous && dir !== `${ROOT}/${slot}`) {
        store.put(crypto.getRandomValues(new Uint8Array(32)), KEY + dir);
      }
    };
    store.delete(OLD_SLOT + slot);
    return store.put(value, key);
  }, { durability: 'strict' });
  if (retired) retireIndex(slot, retired);
}

export async function kvRemove(key) {
  const slot = key.startsWith(SESSION) && key.slice(SESSION.length);
  if (!slot) {
    await withStore('readwrite', (store) => store.delete(key));
    return;
  }
  const dir = sessionDirectory(slot, await kvGet(key));
  const abandoned = (await kvGet(ABANDONED + slot)) !== null;
  if (dir && !abandoned && (await kvGet(KEY + dir)) === null) {
    // Older builds stored plaintext. Verify its removal before accepting
    // sign-out. If OPFS refuses access we cannot establish that it is gone.
    await kvSet(DELETING + dir, '1');
    await indexDestroy(dir, LOCK + dir, false);
  }
  await withStore('readwrite', (store) => {
    const session = store.get(key);
    session.onsuccess = () => {
      const current = sessionDirectory(slot, session.result);
      if (current && current !== dir) {
        // A different login took over while a legacy index was being purged.
        store.transaction.abort();
        return;
      }
      if (current) {
        store.put('1', DELETING + current);
        store.delete(KEY + current);
      }
      store.delete(OLD_SLOT + slot);
      store.delete(key);
    };
    return session;
  }, { durability: 'strict' });
  if (dir) retireIndex(slot, dir);
}

// Written under the abandoned account worker's lock, before its stores or
// registry entry can go. The session remains available to prune_abandoned.
export async function indexAbandonSlot(slot) {
  await withStore('readwrite', (store) => {
    const read = store.get(SESSION + slot);
    read.onsuccess = () => {
      const dir = sessionDirectory(slot, read.result);
      if (dir) {
        store.put('1', DELETING + dir);
        store.delete(KEY + dir);
      }
    };
    return store.put('1', ABANDONED + slot);
  }, { durability: 'strict' });
}

// Changes the value under `key` in one readwrite transaction, so that no
// other change to it, from this worker or another tab's, comes between the
// read and the write. `change` is given the value (null when there is none)
// and returns the new one, null to remove it, or undefined to leave it.
export async function kvUpdate(key, change) {
  await withStore('readwrite', (store) => {
    const read = store.get(key);
    read.onsuccess = () => {
      const next = change(read.result === undefined ? null : read.result);
      if (next === null) store.delete(key);
      else if (next !== undefined) store.put(next, key);
    };
    return read;
  });
}

// How long a deletion may wait for other connections to a database to
// close. The SDK's stores close theirs as soon as a deletion asks; one that
// stays open belongs to something else that still runs the account.
const DELETE_PATIENCE_MS = 10_000;

// Deletions the browser has not finished, including those whose caller
// stopped waiting after the patience: until one settles, opening that
// database waits behind it.
const unsettled = new Set();

// The first screens being written (`firstScreenWrite`), by the write: their
// databases' names. A write goes on in the browser when the account's worker no
// longer waits for it, and a database that is still being made is not listed.
const beingWritten = new Map();

// Resolves once every deletion this worker asked for, and every first screen
// it was writing, has finished, or failed, in the browser.
export async function deletesSettled() {
  while (unsettled.size > 0 || beingWritten.size > 0) {
    await Promise.allSettled([...unsettled, ...beingWritten.keys()]);
  }
}

// Deletes the databases of the stores of an account, whose locations are
// `base` and `base:<name>` (see `store_prefix` in lib.rs), but those of the
// locations or databases in `keep`, and resolves once they are all gone.
// With `only`, those of the location `base` alone go. The SDK names a
// location's databases after it: the location itself, and the location, `::`
// and a store's name. Fails if one cannot be deleted, or is still held open
// elsewhere after the patience; the browser then deletes it once the last
// connection closes, and calling this again waits for that.
export async function deleteDatabases(base, keep, only) {
  const at = (name, location) => name === location || name.startsWith(`${location}::`);
  const listed = await indexedDB.databases();
  const names = new Set([...listed.map(({ name }) => name), ...beingWritten.values()]);
  await Promise.all(
    [...names]
      .filter(
        (name) =>
          name &&
          (at(name, base) || (!only && name.startsWith(`${base}:`))) &&
          !keep.some((kept) => at(name, kept))
      )
      .map(
        (name) =>
          new Promise((resolve, reject) => {
            let timer;
            let settle;
            const settled = new Promise((done) => {
              settle = done;
            });
            unsettled.add(settled);
            const finish = () => {
              clearTimeout(timer);
              unsettled.delete(settled);
              settle();
            };
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = () => {
              finish();
              resolve();
            };
            request.onerror = () => {
              finish();
              reject(request.error ?? new Error(`could not delete ${name}`));
            };
            request.onblocked = () => {
              if (timer !== undefined) return;
              timer = setTimeout(
                () => reject(new Error(`${name} is still open elsewhere`)),
                DELETE_PATIENCE_MS
              );
            };
          })
      )
  );
}

// What a page shows first of an account at its next start, before any worker
// runs (`account/first_screen.rs`): a database of its own beside the login's
// stores, which goes with them. `keptStart.ts` reads it, by these names.
const FIRST_SCREEN_HEAD = 'head';
const FIRST_SCREEN_ROOMS = 'rooms';

export function firstScreenName(location) {
  return `${location}::first-screen`;
}

function firstScreenProtocol(head) {
  try {
    return JSON.parse(head).protocol;
  } catch {
    return null;
  }
}

// Writes `head`, where there is one, and the rows of `rooms` (`[roomId, row]`, null for one that
// went) in one transaction: all of it, or nothing. With `anew`, no row written
// before stays but those of the rooms in `stay`, and not those either where
// another version of the protocol wrote them. A page that reads meanwhile has
// the state before or after.
export async function firstScreenWrite(location, anew, stay, head, rooms) {
  const name = firstScreenName(location);
  const write = writeFirstScreen(name, anew, stay, head, rooms);
  beingWritten.set(write, name);
  try {
    await write;
  } finally {
    beingWritten.delete(write);
  }
}

async function writeFirstScreen(name, anew, stay, head, rooms) {
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(FIRST_SCREEN_HEAD);
      request.result.createObjectStore(FIRST_SCREEN_ROOMS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(
        [FIRST_SCREEN_HEAD, FIRST_SCREEN_ROOMS],
        'readwrite',
        { durability: 'relaxed' }
      );
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
      const rows = transaction.objectStore(FIRST_SCREEN_ROOMS);
      if (anew) {
        const now = new Set(rooms.map(([roomId]) => roomId));
        const was = transaction.objectStore(FIRST_SCREEN_HEAD).get(FIRST_SCREEN_HEAD);
        was.onsuccess = () => {
          if (firstScreenProtocol(was.result) === firstScreenProtocol(head))
            stay.forEach((roomId) => now.add(roomId));
        };
        const before = rows.getAllKeys();
        before.onsuccess = () =>
          before.result.forEach((roomId) => {
            if (!now.has(roomId)) rows.delete(roomId);
          });
      }
      rooms.forEach(([roomId, row]) => {
        if (row === null) rows.delete(roomId);
        else rows.put(row, roomId);
      });
      if (head) transaction.objectStore(FIRST_SCREEN_HEAD).put(head, FIRST_SCREEN_HEAD);
    });
  } finally {
    database.close();
  }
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

// Each row names the sign-in its token is: the service worker answers a
// media address made for one sign-in with that sign-in's token only.
export async function mediaSessionSet(slot, signIn, baseUrl, accessToken) {
  await withMediaStore((store) =>
    store.put({ slot, signIn, baseUrl, accessToken, updatedAt: Date.now() })
  );
}

// Withdraws the token of the sign-in `signIn` of `slot`, decided in the
// same transaction as the deletion: a later sign-in's row stays. Without
// `signIn`, whatever the slot has.
export async function mediaSessionRemove(slot, signIn) {
  await withMediaStore((store) => {
    const request = store.get(slot);
    request.onsuccess = () => {
      const row = request.result;
      if (row && (!signIn || !row.signIn || row.signIn === signIn)) store.delete(slot);
    };
  });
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

export function closeBus(channel) {
  channel.onmessage = null;
  channel.close();
}

// A newer version of the app upgraded a database this worker had open. The
// worker script (`web/src/backend/worker.ts`) listens for this and stops.
export function storeUpgraded(name) {
  globalThis.dispatchEvent(new CustomEvent('dirac-store-upgraded', { detail: name }));
}

// Takes a Web Lock if no one holds it or waits for it. Resolves to a
// function that lets it go, or to null when it is taken, or where the
// browser has no Web Locks.
export function tryLock(name) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.resolve(null);
  return new Promise((resolve) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise((release) => {
          resolve(() => release());
        });
      })
      .catch(() => resolve(null));
  });
}

// Waits for a Web Lock and calls `granted` once this worker holds it.
// Returns a function that lets the lock go, or stops the wait, or null
// where the browser has no Web Locks. Each worker holds the lock named after
// it for as long as it runs (see `web/src/backend/worker.ts`), so holding a
// worker's lock proves that no worker of that name runs.
export function waitForLock(name, granted) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return null;
  const stop = new AbortController();
  let stopped = false;
  let release;
  locks
    .request(name, { signal: stop.signal }, () => {
      // Granted just as the wait was stopped: let go at once.
      if (stopped) return undefined;
      return new Promise((resolve) => {
        release = resolve;
        granted();
      });
    })
    .catch(() => undefined);
  return () => {
    stopped = true;
    if (release) release();
    else stop.abort();
  };
}

// PBKDF2 with HMAC-SHA-512, 64 bytes, for room key exports. WebCrypto runs
// the rounds off this worker's thread, so that the account's sync goes on.
export async function pbkdf2Sha512(passphrase, salt, rounds) {
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-512', salt, iterations: rounds },
    key,
    512
  );
  return new Uint8Array(bits);
}

// The account's message search index runs in a dedicated worker of its own
// that a tab starts (`web/src/backend/indexWorker.ts`): only a dedicated
// worker may use the file handles SQLite keeps it in. The tab hands this
// worker a port to it; when that tab closes, another one starts a new index
// worker and hands its port over, and what the old one left unanswered is
// asked again.

// How long a request waits for a tab to hand a port over.
const INDEX_PATIENCE_MS = 20_000;
// A request sent to an index worker has no deadline here: its tab
// (`webTransport.ts`) is the one judge of whether the worker still works,
// and ends one that stopped. Then reads are answered that the index is
// opening, and changes are asked again of the next worker; after the third
// worker in a row the tab says the index failed, and every request is
// answered so (`indexFail`).

let indexPort = null;
// Why there is no index, once the worker or its tab said so: 'noStorage',
// 'newer' and 'unreadable' are what the worker found, 'failed' that no
// worker could be started or open it, which says nothing about its files.
let indexUnavailable = null;
// The tab ended the index worker and is starting another: searches are
// answered at once that the index is opening, instead of waiting for it;
// changes wait, and go to the next worker.
let indexRestarting = false;
// The directory of the index whose worker the tab let go of because its
// deletion could not wait for it (`indexDestroy`). A request for another
// directory is a new sign-in of the account, which wants a worker again.
let indexLetGoOf = null;

// Whether a request only reads the index (JSON of an `Op`).
const isRead = (op) =>
  /^("state"|"picked"|"cuts"|\{"(search|count|suggest|emoji|message)")/.test(op);
let indexNext = 1;
// Requests sent and not answered yet, by ID: { message, resolve, reject,
// timers }.
const indexPending = new Map();

function indexSend(id) {
  const entry = indexPending.get(id);
  if (entry && indexPort) indexPort.postMessage({ ...entry.message, id });
}

function indexSettle(id, settle) {
  const entry = indexPending.get(id);
  if (!entry) return;
  indexPending.delete(id);
  entry.timers.forEach(clearTimeout);
  settle(entry);
}

export function indexAttach(port) {
  if (indexPort) indexPort.close();
  indexPort = port;
  indexUnavailable = null;
  indexRestarting = false;
  port.onmessage = (event) => {
    if (indexPort !== port) return;
    const message = event.data ?? {};
    if (message.t === 'unavailable') {
      indexUnavailable = ['noStorage', 'newer', 'unreadable'].includes(message.why)
        ? message.why
        : 'failed';
      [...indexPending.keys()].forEach((id) =>
        indexSettle(id, (entry) => entry.reject(new Error(`unavailable:${indexUnavailable}`)))
      );
      return;
    }
    if (message.t !== 'reply') return;
    indexSettle(message.id, (entry) =>
      message.ok ? entry.resolve(message.reply) : entry.reject(new Error(message.error))
    );
  };
  [...indexPending.keys()].forEach(indexSend);
}

// Without a port within `patience`, there is no index for now.
function noPortWithin(id, patience) {
  return setTimeout(() => {
    if (indexPort) return;
    indexSettle(id, (entry) => entry.reject(new Error('unavailable:opening')));
  }, patience);
}

// `patience`: how long the request waits for a port (`INDEX_PATIENCE_MS`
// unless given); `deadline`, if given, how long its answer may take at
// most, as for a deletion that has a way around a worker that hangs.
function indexAsk(message, patience = INDEX_PATIENCE_MS, deadline = undefined) {
  if (indexUnavailable) return Promise.reject(new Error(`unavailable:${indexUnavailable}`));
  return new Promise((resolve, reject) => {
    const id = indexNext;
    indexNext += 1;
    const timers = [noPortWithin(id, patience)];
    if (deadline !== undefined) {
      timers.push(
        setTimeout(() => {
          indexSettle(id, (entry) =>
            entry.reject(new Error('the search index did not answer in time'))
          );
        }, deadline)
      );
    }
    indexPending.set(id, { message, resolve, reject, timers });
    indexSend(id);
  });
}

// The tab ended this account's index worker, which broke or stopped
// answering, and starts another (`webTransport.ts`).
export function indexDetach() {
  if (indexPort) indexPort.close();
  indexPort = null;
  indexRestarting = true;
  [...indexPending.entries()].forEach(([id, entry]) => {
    if (entry.message.t === 'op' && isRead(entry.message.op)) {
      indexSettle(id, (pending) => pending.reject(new Error('unavailable:opening')));
    } else {
      // Asked again of the next worker, if one comes in time.
      entry.timers.push(noPortWithin(id, INDEX_PATIENCE_MS));
    }
  });
}

// The tab failed to start an index worker or ran out of immediate retries.
// Report the failure until another worker takes over.
export function indexFail() {
  if (indexPort) indexPort.close();
  indexPort = null;
  indexRestarting = false;
  indexUnavailable = 'failed';
  [...indexPending.keys()].forEach((id) =>
    indexSettle(id, (entry) => entry.reject(new Error('unavailable:failed')))
  );
}

// Answers a request to the index (JSON) of the login whose stores are at
// `location`, in the directory `dir`, with the index's reply (JSON). The
// index worker opens only that directory, and only while the account's
// session is that login's and nothing waits to delete it
// (`web/src/backend/indexWorker.ts`).
export function indexRequest(location, dir, op) {
  if (indexLetGoOf !== null && dir !== indexLetGoOf) {
    indexLetGoOf = null;
    if (!indexPort) globalThis.dispatchEvent(new CustomEvent('dirac-index-wanted'));
  }
  if (indexRestarting && isRead(op)) return Promise.reject(new Error('unavailable:opening'));
  return indexAsk({ t: 'op', op, dir, location });
}

// How long a deletion waits for the Web Lock of an index, which its worker
// holds for as long as the index is open.
const INDEX_LOCK_PATIENCE_MS = 10_000;

// Runs `run` holding the exclusive Web Lock `lock`, or fails as busy when it
// is not granted within `ms`.
async function underLock(lock, ms, run) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return run();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await locks.request(lock, { signal: controller.signal }, () => {
      clearTimeout(timer);
      return run();
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('unavailable:busy');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// How long the deletion waits for an index worker to be handed over, and
// for the worker's answer: with the removal from here after it
// (`INDEX_REMOVE_WITHIN_MS`), well within the 40 s a sign-out gives the
// deletion of all the account's stores.
const INDEX_DESTROY_PATIENCE_MS = 10_000;
const INDEX_DESTROY_DEADLINE_MS = 10_000;
// How long a directory whose files are still held is tried again.
const INDEX_REMOVE_WITHIN_MS = 20_000;
const INDEX_REMOVE_PAUSE_MS = 500;
const INDEX_CLEANUP_PAUSE_MS = 1_000;
const INDEX_CLEANUP_MAX_PAUSE_MS = 10_000;

const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// How long one call to the private file system gets.
const STORAGE_STEP_MS = 5_000;

// `promise`, or a failure once `ms` have passed without an answer.
function withDeadline(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} gave no answer in ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Whether a database of this name is in this browser.
export async function databaseExists(name) {
  const databases = await indexedDB.databases();
  return databases.some((database) => database.name === name);
}

// The slots something is stored under in this browser by the names Dirac
// gives them: databases `dirac-<slot>` and `dirac-<slot>:...`, search index
// directories `.dirac-search/<slot>`, media sessions. A slot is 16 lower
// case letters and digits; other names are not slots. Only those the
// registry knows it made are ever deleted (see `Hub::sweep` in lib.rs).
export async function storedSlots() {
  const slots = new Set();
  const slotOf = /^dirac-([a-z0-9]{16})(?::|$)/;
  const databases = await indexedDB.databases();
  databases.forEach((database) => {
    const match = slotOf.exec(database.name ?? '');
    if (match) slots.add(match[1]);
  });
  try {
    const root = await withDeadline(
      navigator.storage.getDirectory(),
      STORAGE_STEP_MS,
      'the private file system'
    );
    const parent = await withDeadline(
      root.getDirectoryHandle('.dirac-search'),
      STORAGE_STEP_MS,
      'the search index directory'
    );
    // eslint-disable-next-line no-restricted-syntax
    for await (const name of parent.keys()) {
      if (/^[a-z0-9]{16}$/.test(name)) slots.add(name);
    }
  } catch {
    // No private file system, or no index in it.
  }
  const database = await openMedia();
  try {
    const rows = await new Promise((resolve, reject) => {
      const request = database
        .transaction(MEDIA_STORE, 'readonly')
        .objectStore(MEDIA_STORE)
        .getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    rows.forEach((slot) => {
      if (typeof slot === 'string') slots.add(slot);
    });
  } finally {
    database.close();
  }
  return [...slots];
}

// Errors with which a browser says it gives this origin no private file
// system at all (Firefox's private windows, for one), as opposed to one
// that failed this time.
const NO_STORAGE_ERRORS = new Set(['SecurityError', 'NotSupportedError']);

// Removes an index directory of the origin's private file system (`dir`,
// such as `.dirac-search/<slot>`) from this worker, without the index
// worker: one that closed, failed to open or never ran leaves it to this.
// The index workers close their files once the account's worker is gone,
// so a directory still held is tried again for a while. Every call has a
// deadline, and only a browser without the file system counts as having
// nothing to remove.
async function removeIndexDirectory(dir) {
  const getDirectory = globalThis.navigator?.storage?.getDirectory;
  if (typeof getDirectory !== 'function') throw new Error('unavailable:noStorage');
  const [parentName, name] = dir.split('/');
  const until = Date.now() + INDEX_REMOVE_WITHIN_MS;
  let last;
  for (let attempt = 0; attempt === 0 || Date.now() < until; attempt += 1) {
    try {
      const root = await withDeadline(
        navigator.storage.getDirectory(),
        STORAGE_STEP_MS,
        'the private file system'
      );
      const parent = await withDeadline(
        root.getDirectoryHandle(parentName),
        STORAGE_STEP_MS,
        'the search index directory'
      );
      await withDeadline(
        parent.removeEntry(name, { recursive: true }),
        STORAGE_STEP_MS,
        'removing the search index'
      );
      return;
    } catch (error) {
      if (error?.name === 'NotFoundError') return;
      if (attempt === 0 && NO_STORAGE_ERRORS.has(error?.name)) {
        throw new Error('unavailable:noStorage');
      }
      last = error;
      await pause(INDEX_REMOVE_PAUSE_MS);
    }
  }
  throw new Error(`the search index could not be removed: ${last}`);
}

// Deletes the index in `dir`, closed or not, open or failed: that it is to
// be deleted is written down first. The worker releases the open index
// and clears it for a reset; retirement removes the directory only from
// here under its Web Lock `lock`. Fails as busy while something else holds
// that lock past the patience, and the deletion stays written down for the
// next try: nothing opens the index meanwhile.
export async function indexReset(dir, lock) {
  await kvSet(DELETING + dir, '1');
  return indexDestroy(dir, lock, true);
}

async function indexDestroy(dir, lock, reopen) {
  // An index that could not be opened is made again: a new index worker
  // opens the new one. With `reopen` false the login ends, and nothing
  // opens the location again.
  const broken = ['failed', 'newer', 'unreadable'].includes(indexUnavailable);
  // The worker has a deadline to answer. One that does not, as when a call
  // to the private file system never settles, is let go: nothing more is
  // sent to it, what waited on it fails, and the tab ends it at once
  // (`webTransport.ts`), which lets its lock go.
  let unanswered = false;
  const askedPort = indexPort;
  if (askedPort && !indexUnavailable) {
    try {
      await indexAsk(
        { t: 'destroy', dir, remove: reopen },
        INDEX_DESTROY_PATIENCE_MS,
        INDEX_DESTROY_DEADLINE_MS
      );
    } catch (error) {
      unanswered = String(error).includes('did not answer in time');
    }
  }
  if (unanswered && indexPort === askedPort && indexPort) {
    indexPort.close();
    indexPort = null;
    [...indexPending.keys()].forEach((id) =>
      indexSettle(id, (entry) => entry.reject(new Error('unavailable:opening')))
    );
  }
  if (broken && indexPort === askedPort && indexPort) {
    indexPort.close();
    indexPort = null;
  }
  if (unanswered && !indexPort && !(broken && reopen)) {
    if (!reopen) indexLetGoOf = dir;
    globalThis.dispatchEvent(new CustomEvent(reopen ? 'dirac-index-wanted' : 'dirac-index-let-go'));
  }
  await underLock(lock, INDEX_LOCK_PATIENCE_MS, async () => {
    await removeIndexDirectory(dir);
    await kvRemove(DELETING + dir);
  });
  if (broken && reopen) {
    indexUnavailable = null;
    globalThis.dispatchEvent(new CustomEvent('dirac-index-wanted'));
  }
}

// The names in the directory `root` of the private file system, none where
// it has no such directory.
async function indexDirectories(root) {
  const getDirectory = globalThis.navigator?.storage?.getDirectory;
  if (typeof getDirectory !== 'function') throw new Error('unavailable:noStorage');
  let parent;
  try {
    const top = await withDeadline(
      navigator.storage.getDirectory(),
      STORAGE_STEP_MS,
      'the private file system'
    );
    parent = await withDeadline(
      top.getDirectoryHandle(root),
      STORAGE_STEP_MS,
      'the search index directory'
    );
  } catch (error) {
    if (error?.name === 'NotFoundError') return [];
    if (NO_STORAGE_ERRORS.has(error?.name)) throw new Error('unavailable:noStorage');
    throw error;
  }
  const names = [];
  for await (const [name] of parent.entries()) names.push(name);
  return names;
}

// A logout immediately revokes the live worker; its bounded retirement
// and deletion continue independently of the session transaction.
function retireIndex(slot, dir) {
  for (const [id, entry] of indexPending) {
    if (entry.message.dir === dir && entry.message.t === 'op') {
      indexSettle(id, (pending) => pending.reject(new Error('unavailable:busy')));
    }
  }
  const channel = new BroadcastChannel('dirac-search-revoked');
  channel.postMessage({ slot, dir });
  channel.close();
  void indexDestroy(dir, LOCK + dir, false).catch((error) => {
    reportCleanup(error);
    retrySearchCleanup(slot);
  });
}

function reportCleanup(error) {
  if (!String(error).includes('unavailable:noStorage')) {
    console.warn('Could not finish search index cleanup.', error);
  }
}

function slotOf(dir) {
  const name = dir.slice(ROOT.length + 1);
  if (!name.startsWith('~')) return name;
  const [, encoded] = /^~((?:[0-9a-f]{2})+)\.(?:[0-9a-f]{2})+$/u.exec(name) ?? [];
  if (!encoded) return undefined;
  return new TextDecoder().decode(Uint8Array.from(encoded.match(/../gu), (pair) => parseInt(pair, 16)));
}

async function unownedIndex(dir, slot, mark) {
  let unowned = false;
  await withStore(mark ? 'readwrite' : 'readonly', (store) => {
    const registry = store.get('registry');
    const session = store.get(SESSION + slot);
    session.onsuccess = () => {
      const { accounts } = JSON.parse(registry.result ?? '{"accounts":[]}');
      const account = accounts.find((entry) => entry.slot === slot);
      const current = sessionDirectory(slot, session.result);
      unowned = !account || (current ? current !== dir : !account.user_id || !!account.cleanup);
      if (unowned && mark) {
        store.put('1', DELETING + dir);
        store.delete(KEY + dir);
      }
    };
    return session;
  }, mark ? { durability: 'strict' } : undefined);
  return unowned;
}

async function cleanUnowned(dir, slot) {
  if (!(await unownedIndex(dir, slot, true))) return;
  await underLock(LOCK + dir, INDEX_LOCK_PATIENCE_MS, async () => {
    // Recheck ownership under the lock before touching the directory.
    if (!(await unownedIndex(dir, slot, false))) return;
    await removeIndexDirectory(dir);
    await kvRemove(DELETING + dir);
  });
}

async function cleanupIndexes(slot) {
  const keys = await withStore('readonly', (store) => store.getAllKeys());
  const dirs = new Set(
    keys.filter((key) => key.startsWith(DELETING)).map((key) => key.slice(DELETING.length))
  );
  for (const key of keys.filter((name) => name.startsWith(OLD_CLEANUP))) {
    dirs.add(`${ROOT}/${key.slice(OLD_CLEANUP.length)}`);
  }
  // An older build or a crash could have left a directory without a record.
  // Still process recorded retirements if listing directories fails.
  let scanFailed = false;
  try {
    const names = await withDeadline(
      indexDirectories(ROOT),
      3 * STORAGE_STEP_MS,
      'listing search indexes'
    );
    for (const name of names) dirs.add(`${ROOT}/${name}`);
  } catch (error) {
    scanFailed = !String(error).includes('unavailable:noStorage');
    reportCleanup(error);
  }
  const failed = new Set();
  await Promise.all([...dirs].map(async (dir) => {
    const owner = slotOf(dir);
    if (!owner || (slot && owner !== slot)) return;
    try {
      await cleanUnowned(dir, owner);
    } catch (error) {
      failed.add(owner);
      reportCleanup(error);
    }
  }));
  // Retry is complete for unowned legacy directories only. An owned legacy
  // index with a pending reset still needs its worker to handle the marker.
  for (const key of keys.filter((name) => name.startsWith(OLD_CLEANUP))) {
    const owner = key.slice(OLD_CLEANUP.length);
    if (slot && owner !== slot) continue;
    if ((await kvGet(DELETING + `${ROOT}/${owner}`)) === null &&
        sessionDirectory(owner, await kvGet(SESSION + owner)) !== `${ROOT}/${owner}`) {
      await kvRemove(key);
    }
  }
  // A pruned slot can have a stale session after a crash. Its tombstone and
  // session can go once the registry no longer names it. A marked slot still
  // listed is for the hub to finish pruning on its next start.
  for (const key of keys.filter((name) => name.startsWith(ABANDONED))) {
    const owner = key.slice(ABANDONED.length);
    if (scanFailed || failed.has(owner) || (slot && owner !== slot)) continue;
    await withStore('readwrite', (store) => {
      const read = store.get('registry');
      read.onsuccess = () => {
        const { accounts } = JSON.parse(read.result ?? '{"accounts":[]}');
        if (accounts.some((account) => account.slot === owner)) return;
        store.delete(SESSION + owner);
        store.delete(key);
      };
      return read;
    });
  }
  return scanFailed || failed.size > 0;
}

// One cleanup loop per slot (or the startup sweep). A request received
// while a scan is in flight asks for another scan, since that scan may
// have read the keys before the new retirement was recorded.
const searchCleanup = new Map();

export function retrySearchCleanup(slot = '') {
  if (searchCleanup.has(slot)) {
    searchCleanup.set(slot, true);
    return;
  }
  void (async () => {
    let delay = INDEX_CLEANUP_PAUSE_MS;
    do {
      searchCleanup.set(slot, false);
      let failed;
      try {
        failed = await cleanupIndexes(slot);
      } catch (error) {
        reportCleanup(error);
        failed = true;
      }
      if (failed) {
        searchCleanup.set(slot, true);
        await pause(delay);
        delay = Math.min(delay * 2, INDEX_CLEANUP_MAX_PAUSE_MS);
      } else delay = INDEX_CLEANUP_PAUSE_MS;
    } while (searchCleanup.get(slot));
    searchCleanup.delete(slot);
  })();
}
