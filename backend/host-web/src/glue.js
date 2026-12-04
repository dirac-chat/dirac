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

// How long a deletion may wait for other connections to a database to
// close. The SDK's stores close theirs as soon as a deletion asks; one that
// stays open belongs to something else that still runs the account.
const DELETE_PATIENCE_MS = 10_000;

// Deletions the browser has not finished, including those whose caller
// stopped waiting after the patience: until one settles, opening that
// database waits behind it.
const unsettled = new Set();

// Resolves once every deletion this worker asked for has finished, or
// failed, in the browser.
export async function deletesSettled() {
  while (unsettled.size > 0) {
    await Promise.allSettled([...unsettled]);
  }
}

// Deletes the databases of the stores of an account, whose locations are
// `base` and `base:<name>` (see `store_prefix` in lib.rs), but those of the
// location `keep` when it is given, and resolves once they are all gone.
// With `only`, those of the location `base` alone go. The SDK names a
// location's databases after it: the location itself, and the location, `::`
// and a store's name. Fails if one cannot be deleted, or is still held open
// elsewhere after the patience; the browser then deletes it once the last
// connection closes, and calling this again waits for that.
export async function deleteDatabases(base, keep, only) {
  const at = (name, location) => name === location || name.startsWith(`${location}::`);
  const databases = await indexedDB.databases();
  await Promise.all(
    databases
      .filter(
        (database) =>
          database.name &&
          (at(database.name, base) || (!only && database.name.startsWith(`${base}:`))) &&
          !(keep && at(database.name, keep))
      )
      .map(
        (database) =>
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
            const request = indexedDB.deleteDatabase(database.name);
            request.onsuccess = () => {
              finish();
              resolve();
            };
            request.onerror = () => {
              finish();
              reject(request.error ?? new Error(`could not delete ${database.name}`));
            };
            request.onblocked = () => {
              if (timer !== undefined) return;
              timer = setTimeout(
                () => reject(new Error(`${database.name} is still open elsewhere`)),
                DELETE_PATIENCE_MS
              );
            };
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
// Why there is no index ('noStorage', 'failed'), once the worker said so.
let indexUnavailable = null;
// The tab ended the index worker and is starting another: searches are
// answered at once that the index is opening, instead of waiting for it;
// changes wait, and go to the next worker.
let indexRestarting = false;
// The tab gave the index up (`indexFail`): no worker is taken until it is
// made again.
let indexGivenUp = false;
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
  if (indexGivenUp) {
    port.close();
    return;
  }
  if (indexPort) indexPort.close();
  indexPort = port;
  indexUnavailable = null;
  indexRestarting = false;
  port.onmessage = (event) => {
    const message = event.data ?? {};
    if (message.t === 'unavailable') {
      indexUnavailable = ['noStorage', 'newer'].includes(message.why) ? message.why : 'failed';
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

// The tab ended the third index worker in a row that never had the index
// open: the index fails here, and says so, until it is deleted and made
// again from the settings, or the app starts again.
export function indexFail() {
  if (indexPort) indexPort.close();
  indexPort = null;
  indexRestarting = false;
  indexGivenUp = true;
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

// Where it is written down that an index is to be deleted: that of the
// directory `dir`, or every one of the account in `slot`. The index worker
// reads the same keys, and opens no index either names.
const deletingKey = (dir) => `search-deleting/${dir}`;
const deletingSlotKey = (slot) => `search-deleting-slot/${slot}`;

// Writes down, before anything is deleted, that the index in `dir`, or
// every index of the account in `slot`, is to be deleted. It stays written
// until the deletion settled (`indexDestroy`, `indexDestroySlot`).
export async function indexDeleting(dir, slot) {
  if (dir) await kvSet(deletingKey(dir), '1');
  if (slot) await kvSet(deletingSlotKey(slot), '1');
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
// be deleted is written down first; the index worker is asked to close and
// delete it where it has it open; the directory `dir` is then removed from
// here under its Web Lock `lock`. Fails as busy while something else holds
// that lock past the patience, and the deletion stays written down for the
// next try: nothing opens the index meanwhile.
export async function indexDestroy(dir, lock, reopen) {
  await kvSet(deletingKey(dir), '1');
  // An index that could not be opened is made again: a new index worker
  // opens the new one. With `reopen` false the login ends, and nothing
  // opens the location again.
  const broken = indexGivenUp || indexUnavailable === 'failed' || indexUnavailable === 'newer';
  // The worker has a deadline to answer. One that does not, as when a call
  // to the private file system never settles, is let go: nothing more is
  // sent to it, what waited on it fails, and the tab ends it at once
  // (`webTransport.ts`), which lets its lock go.
  let unanswered = false;
  if (indexPort && !indexUnavailable) {
    try {
      await indexAsk({ t: 'destroy', dir }, INDEX_DESTROY_PATIENCE_MS, INDEX_DESTROY_DEADLINE_MS);
    } catch (error) {
      unanswered = String(error).includes('did not answer in time');
    }
  }
  if (unanswered && indexPort) {
    indexPort.close();
    indexPort = null;
    [...indexPending.keys()].forEach((id) =>
      indexSettle(id, (entry) => entry.reject(new Error('unavailable:opening')))
    );
  }
  if (broken && indexPort) {
    indexPort.close();
    indexPort = null;
  }
  if (unanswered && !(broken && reopen)) {
    if (!reopen) indexLetGoOf = dir;
    globalThis.dispatchEvent(new CustomEvent(reopen ? 'dirac-index-wanted' : 'dirac-index-let-go'));
  }
  await underLock(lock, INDEX_LOCK_PATIENCE_MS, async () => {
    await removeIndexDirectory(dir);
    await kvRemove(deletingKey(dir));
  });
  if (broken && reopen) {
    indexGivenUp = false;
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

// Deletes every index of the account in `slot` but the one in `keep`: that
// of its session from before each login had stores of its own (`legacy`),
// and those of its logins, whose directories under `root` start with
// `prefix`. Each goes as `indexDestroy` deletes it, under its own Web Lock
// (`lockPrefix` and the directory). With none kept, that every one of them
// is to be deleted is let go of once they all are.
export async function indexDestroySlot(root, legacy, prefix, keep, slot, lockPrefix) {
  const dirs = (await indexDirectories(root))
    .map((name) => ({ name, dir: `${root}/${name}` }))
    .filter(({ name, dir }) => dir === legacy || name.startsWith(prefix))
    .map(({ dir }) => dir)
    .filter((dir) => dir !== keep);
  let failure;
  for (const dir of dirs) {
    try {
      await indexDestroy(dir, `${lockPrefix}${dir}`, false);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  if (!keep && slot) await kvRemove(deletingSlotKey(slot));
}
