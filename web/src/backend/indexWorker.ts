// The worker that holds the message search index of one account in the
// browser. SQLite keeps the index in the origin's private file system,
// through file handles only a dedicated worker may open, while the account's
// backend runs in a shared worker. So one tab per account starts this worker
// (`webTransport.ts`, which elects that tab with a Web Lock) and hands the
// account's worker a port to it; the account's backend sends its requests
// through that port (`backend/host-web/src/glue.js`).

import init, { IndexDb, indexDirectory, indexLock } from 'dirac-index-web';

/**
 * A request of the account's worker: one of the index of the login whose
 * stores are at `location`, in `dir`; or the deletion of the index in `dir`.
 */
type Ask =
  | { t: 'op'; id: number; op: string; dir: string; location: string }
  | { t: 'destroy'; id: number; dir: string };

/** How often, and how far apart, opening is tried while another worker lets go. */
const OPEN_TRIES = 40;
const OPEN_PAUSE_MS = 500;
/** How long opening may take before the worker stops saying it answers. */
const OPEN_PATIENCE_MS = 25_000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const noStorage = (error: unknown) => String(error).startsWith('noStorage');
/** In the error of an index a newer version of the app wrote (`dirac_index::NEWER`). */
const NEWER = 'written by a newer version of the app';

let slot = '';
let db: IndexDb | undefined;
/**
 * The index this worker holds the Web Lock of (`indexLock`), and how to let
 * it go: taken before its files are opened, and let go once they are
 * closed, or deleted. Nothing else opens, replaces or deletes the index
 * meanwhile, in any tab.
 */
let held: { dir: string; release: () => void } | undefined;
/** How long the worker waits for the lock of an index another still holds. */
const LOCK_PATIENCE_MS = 20_000;
/** Opening the index failed for good here: a new worker may do better. */
let failed = false;
/** Since when the index is being opened. */
let openingSince: number | undefined;
/** Set by a browser suite: requests are carried out and their answers lost. */
let holding = false;
/** Set by a browser suite: removing the index's directory never settles. */
let hangDeletion = false;
/** Why the index's code could not be loaded here, if it could not. */
let initFailure: unknown;

const tellTab = (message: unknown) =>
  (globalThis as unknown as { postMessage: (message: unknown) => void }).postMessage(message);

/** How many phases of work are under way: they nest, as opening in a request. */
let working = 0;
/**
 * Since when the outermost phase of work under way runs. The tab ends a
 * worker busy for too long, however well it answers its pings meanwhile: a
 * call to the private file system that never settles leaves the worker free
 * to answer them, and every request behind it waiting.
 */
let workingSince: number | undefined;

/**
 * Tells the tab a phase of work on the index starts (`on`) or ended. The
 * worker cannot answer the tab's pings while the index works, which can
 * take a while for a large room deleted, and the tab waits longer for a
 * worker that is at work. The tab hears of the first phase starting and
 * the last one ending: opening the index inside a request does not end the
 * request's phase.
 */
const busy = (on: boolean) => {
  working += on ? 1 : -1;
  if (on && working === 1) workingSince = Date.now();
  if (!on && working === 0) workingSince = undefined;
  // A worker held by a browser suite says nothing at all.
  if (holding) return;
  if (on ? working !== 1 : working !== 0) return;
  (globalThis as unknown as { postMessage: (message: unknown) => void }).postMessage({
    t: 'busy',
    on,
    since: workingSince,
  });
};

/**
 * Opens the index in `dir`. The worker of a tab that just closed may still
 * hold its files for a moment: opening is tried again until it lets go.
 */
async function openTrying(dir: string): Promise<IndexDb> {
  let last: unknown;
  for (let attempt = 0; attempt < OPEN_TRIES; attempt += 1) {
    busy(true);
    try {
      // eslint-disable-next-line no-await-in-loop
      return await IndexDb.open(dir);
    } catch (error) {
      if (noStorage(error)) throw error;
      last = error;
      // eslint-disable-next-line no-await-in-loop
      await pause(OPEN_PAUSE_MS);
    } finally {
      busy(false);
    }
  }
  throw last;
}

/** An index this worker may not open now: answered as busy. */
class Refused extends Error {}

/** Closes the index, if it is open, and lets its lock go. */
function letGo() {
  if (db) {
    db.close();
    db.free();
    db = undefined;
  }
  held?.release();
  held = undefined;
}

/** Takes the Web Lock of the index in `dir`, waiting a while for it. */
function takeLock(dir: string): Promise<() => void> {
  const locks = (globalThis as unknown as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return Promise.resolve(() => undefined);
  return new Promise((resolve, reject) => {
    locks
      .request(
        indexLock(dir),
        { signal: AbortSignal.timeout(LOCK_PATIENCE_MS) },
        () =>
          new Promise<void>((release) => {
            resolve(release);
          })
      )
      .catch((error: unknown) => {
        // The timer aborts with a TimeoutError; an index another holds is
        // busy, not failed.
        const name = (error as DOMException)?.name;
        reject(name === 'AbortError' || name === 'TimeoutError' ? new Refused('locked') : error);
      });
  });
}

/** A value the account's worker keeps (`backend/host-web/src/glue.js`). */
function stored(key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dirac-app', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const read = database.transaction('values', 'readonly').objectStore('values').get(key);
      read.onsuccess = () => {
        database.close();
        resolve(read.result);
      };
      read.onerror = () => {
        database.close();
        reject(read.error);
      };
    };
  });
}

/** Removes a value the account's worker keeps (`stored`). */
function unstore(key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dirac-app', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('values', 'readwrite');
      transaction.objectStore('values').delete(key);
      transaction.oncomplete = () => {
        database.close();
        resolve();
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error);
      };
    };
  });
}

/** Removes the directory `dir`, once nothing holds its files. */
async function removeDirectory(dir: string) {
  if (import.meta.env.DEV && hangDeletion) await new Promise(() => {});
  const root = await navigator.storage.getDirectory();
  const [parent, name] = dir.split('/');
  try {
    const directory = await root.getDirectoryHandle(parent);
    await directory.removeEntry(name, { recursive: true });
  } catch (error) {
    if ((error as DOMException)?.name !== 'NotFoundError') throw error;
  }
}

/** `refusal` when all that keeps the index from opening is its own deletion. */
const DELETION_WAITS = 'its deletion waits';

/** The indexes this worker opened. */
const openedHere = new Set<string>();

/**
 * Why the index of the login at `location`, in `dir`, may not be opened now,
 * read under its lock: its deletion, or that of every index of the account,
 * is written down (`indexDeleting` in `glue.js`); or the account's session
 * is not that login's (`StoredSession` in `backend/core/src/account/auth.rs`,
 * whose stores are at `dirac-<slot>` or `dirac-<slot>:<name>`). A request a
 * login queued before it ended, or before its index was to be deleted, so
 * never opens, nor makes again, what it no longer may.
 */
async function refusal(dir: string, location: string): Promise<string | undefined> {
  if ((await stored(`search-deleting-slot/${slot}`)) !== undefined) return 'the account goes';
  const session = await stored(`session/${slot}`);
  if (typeof session !== 'string') return 'the account has no session';
  let stores: unknown;
  try {
    stores = (JSON.parse(session) as { stores?: unknown }).stores;
  } catch {
    return 'the session cannot be read';
  }
  const own = typeof stores === 'string' ? `dirac-${slot}:${stores}` : `dirac-${slot}`;
  if (own !== location || indexDirectory(location) !== dir) return 'another login runs';
  if ((await stored(`search-deleting/${dir}`)) !== undefined) return DELETION_WAITS;
  return undefined;
}

/**
 * Opens the index of the login at `location`, in `dir`, under its lock, if
 * it may be (`refusal`); a worker holding another lets that index go first.
 */
async function bind(dir: string, location: string) {
  if (db && held?.dir === dir) return;
  if (held && held.dir !== dir) letGo();
  openingSince ??= Date.now();
  try {
    if (!held) held = { dir, release: await takeLock(dir) };
    let why = await refusal(dir, location);
    // The running login's own index was being made again (the settings'
    // reset) when the app stopped: before this worker first opens it, the
    // deletion is finished here, under its lock, and the index is made
    // anew. A worker that opened it already leaves the deletion under way
    // to the one deleting it.
    if (why === DELETION_WAITS && !openedHere.has(dir)) {
      await removeDirectory(dir);
      await unstore(`search-deleting/${dir}`);
      why = await refusal(dir, location);
    }
    if (why !== undefined) {
      letGo();
      throw new Refused(why);
    }
    db = await openTrying(dir);
    openedHere.add(dir);
  } catch (error) {
    if (!db) letGo();
    throw error;
  } finally {
    openingSince = undefined;
  }
}

async function answer(port: MessagePort, ask: Ask) {
  busy(true);
  try {
    let reply: string;
    if (ask.t === 'destroy') {
      // Only the index this worker holds; the account's worker removes any
      // other under its lock.
      if (held?.dir === ask.dir) {
        try {
          db?.destroy();
          db?.free();
          db = undefined;
          await removeDirectory(ask.dir);
        } finally {
          letGo();
        }
      }
      reply = '"done"';
    } else {
      await bind(ask.dir, ask.location);
      const index = db as IndexDb | undefined;
      if (!index) throw new Error('the index is closed');
      reply = index.handle(ask.op);
      // Closed: its files and its lock go.
      if (ask.op === '"close"') {
        index.free();
        db = undefined;
        letGo();
      }
    }
    if (!holding) port.postMessage({ t: 'reply', id: ask.id, ok: true, reply });
  } catch (error) {
    port.postMessage({ t: 'reply', id: ask.id, ok: false, error: String(error) });
  } finally {
    busy(false);
  }
  // A request went through to its end: the tab counts the workers it
  // replaces in a row from here (`webTransport.ts`), so that one request
  // that hangs every worker it is asked of is not asked forever.
  if (!holding) tellTab({ t: 'answered' });
}

/**
 * Lets go of the index's files once the account's worker is gone, which
 * its Web Lock tells: the lock is asked for now, behind that worker, so
 * this worker has it, and has closed the files, before anyone else who
 * asks for it later, such as a removal of the account. Then this worker
 * ends, and the tab lets another start when it is wanted.
 */
const endWithTheAccount = () => {
  const locks = (globalThis as unknown as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return;
  locks.request(`dirac-worker:dirac-account-${slot}`, () => {
    letGo();
    (globalThis as unknown as { postMessage: (message: unknown) => void }).postMessage({
      t: 'ended',
    });
    (globalThis as unknown as { close: () => void }).close();
  });
};

const start = async (port: MessagePort) => {
  // One request at a time, in the order they came. The index opens with
  // the first, which comes from the account's worker once it runs: a worker
  // that is never asked anything holds no files. Loading the index's code
  // is the first phase of work, and counts as opening: a worker whose code
  // never loads stops answering the tab's pings, and is replaced.
  openingSince = Date.now();
  busy(true);
  let queue: Promise<unknown> = init()
    .catch((error) => {
      initFailure = error;
      failed = true;
    })
    .finally(() => {
      openingSince = undefined;
      busy(false);
    });
  let asked = false;
  const opened = async (dir: string, location: string) => {
    if (db && held?.dir === dir) return;
    if (initFailure !== undefined) {
      port.postMessage({ t: 'unavailable', why: 'failed', error: String(initFailure) });
      throw initFailure;
    }
    try {
      await bind(dir, location);
    } catch (error) {
      // Not this worker's failure: the index may not be opened now.
      if (error instanceof Refused) throw error;
      let why = 'failed';
      if (noStorage(error)) why = 'noStorage';
      else if (String(error).includes(NEWER)) why = 'newer';
      // A new worker may open what this one could not, but not a file a
      // newer version of the app wrote: this one keeps answering, and the
      // reason stays what it is.
      if (why === 'failed') failed = true;
      port.postMessage({ t: 'unavailable', why, error: String(error) });
      throw error;
    }
  };
  // eslint-disable-next-line no-param-reassign
  port.onmessage = (event: MessageEvent<Ask>) => {
    const ask = event.data;
    if (!asked) {
      asked = true;
      endWithTheAccount();
    }
    queue = queue.then(async () => {
      // One phase from the open to the answer.
      busy(true);
      try {
        if (ask.t === 'op') {
          try {
            await opened(ask.dir, ask.location);
          } catch (error) {
            if (error instanceof Refused) {
              port.postMessage({ t: 'reply', id: ask.id, ok: false, error: 'unavailable:busy' });
            }
            return;
          }
        }
        await answer(port, ask);
      } finally {
        busy(false);
      }
    });
  };
};

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{ t?: string; slot?: string; ms?: number }>) => void) | null;
};

scope.onmessage = (event) => {
  // The tab asks now and then whether this worker still answers.
  // It answers only once a query of the index went through, or while it
  // holds none and is not opening one: a worker whose index stopped
  // answering, or could not be opened, says nothing, and is replaced.
  if (event.data?.t === 'ping') {
    if (failed || holding) return;
    if (db) {
      try {
        db.handle('"cuts"');
      } catch {
        return;
      }
    } else if (openingSince !== undefined && Date.now() - openingSince > OPEN_PATIENCE_MS) {
      return;
    }
    (globalThis as unknown as { postMessage: (message: unknown) => void }).postMessage({
      t: 'pong',
      open: !!db,
      // A phase of work under way goes on after this answer, and has run
      // since then.
      busy: working > 0,
      since: workingSince,
    });
    return;
  }
  // The browser suites break this worker on purpose; never in a production
  // build.
  if (import.meta.env.DEV && event.data?.t === 'hold') {
    holding = true;
    return;
  }
  if (import.meta.env.DEV && event.data?.t === 'hangDeletion') {
    hangDeletion = true;
    return;
  }
  // Works without a pause for as long as a slow request of the index.
  if (import.meta.env.DEV && event.data?.t === 'stall') {
    busy(true);
    const until = Date.now() + Number(event.data.ms);
    while (Date.now() < until) {
      // Nothing else runs meanwhile, as in a request.
    }
    busy(false);
    return;
  }
  if (import.meta.env.DEV && event.data?.t === 'crash') {
    throw new Error('broken on purpose by a test');
  }
  const [port] = event.ports;
  if (event.data?.t !== 'open' || typeof event.data.slot !== 'string' || !port) return;
  slot = event.data.slot;
  start(port);
};
