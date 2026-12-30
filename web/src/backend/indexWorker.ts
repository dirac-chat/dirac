// The worker that holds the message search index of one account in the
// browser. SQLite keeps the index in the origin's private file system,
// through file handles only a dedicated worker may open, while the account's
// backend runs in a shared worker. So one tab per account starts this worker
// (`webTransport.ts`, which elects that tab with a Web Lock) and hands the
// account's worker a port to it; the account's backend sends its requests
// through that port (`backend/host-web/src/glue.js`).

import init, { IndexDb, IndexPool, indexDirectory, indexLock } from 'dirac-index-web';
import { INDEX_PORT_PROTOCOL } from './workerControl';

/**
 * A request of the account's worker: one of the index of the login whose
 * stores are at `location`, in `dir`; or the deletion of the index in `dir`.
 */
type Ask =
  | { t: 'op'; id: number; op: string; dir: string; location: string }
  | { t: 'destroy'; id: number; dir: string; remove: boolean };

/** How often, and how far apart, opening is tried while another worker lets go. */
const OPEN_TRIES = 40;
const OPEN_PAUSE_MS = 500;
/** How long opening may take before the worker stops saying it answers. */
const OPEN_PATIENCE_MS = 25_000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const noStorage = (error: unknown) =>
  String(error instanceof Error ? error.message : error).startsWith('noStorage');
/** In the error of an index a newer version of the app wrote (`dirac_index::NEWER`). */
const NEWER = 'written by a newer version of the app';
/** In the error of an index whose file cannot be read (`dirac_index::UNREADABLE`). */
const UNREADABLE = "the search index's file cannot be read";
/** How long the worker waits before it reads again a file it could not read. */
const UNREADABLE_PAUSE_MS = 500;

let slot = '';
let db: IndexDb | undefined;
let boundLocation: string | undefined;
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

// Which script this is: a tab of an older build that moved to this build's
// backend runs it when it comes to hold the index (`webTransport.ts`).
tellTab({
  t: 'script',
  script: (globalThis as { location?: { href?: string } }).location?.href,
  protocol: INDEX_PORT_PROTOCOL,
});

/** How many phases of work are under way: they nest, as opening in a request. */
let working = 0;
/**
 * Since when the outermost phase of work under way runs. The tab ends a
 * worker busy for too long, however well it answers its pings meanwhile: a
 * call to the private file system that never settles leaves the worker free
 * to answer them, and every request behind it waiting.
 */
let workingSince: number | undefined;
/** Whether the last the tab heard of the work is that a phase started. */
let toldBusy = false;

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
  if (on ? working !== 1 : working !== 0) return;
  // A worker held by a browser suite says nothing more, but that the work it
  // told of before is over: the tab waits far longer for one at work.
  if (holding && !toldBusy) return;
  toldBusy = on;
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
async function privateDirectory() {
  try {
    return await navigator.storage.getDirectory();
  } catch {
    // WebKit can say UnknownError when it refuses storage in this window.
    throw new Error('noStorage: the browser did not open its private file system');
  }
}

async function prepareTrying(dir: string) {
  let last: unknown;
  for (let attempt = 0; attempt < OPEN_TRIES; attempt += 1) {
    busy(true);
    try {
      // eslint-disable-next-line no-await-in-loop
      return await IndexPool.prepare(dir);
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
    db.revoke();
    db.free();
    db = undefined;
  }
  boundLocation = undefined;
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

function openStorage(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dirac-app', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('values');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

const keyOf = (dir: string) => `search-key/${dir}`;
const deleting = (dir: string) => `search-deleting/${dir}`;

/** Why an index that belongs to the running login may be temporarily closed. */
const DELETION_WAITS = 'its deletion waits';

/**
 * Runs a synchronous SQLite operation inside the IndexedDB transaction that
 * checks its login. Revoking the session or key therefore commits either
 * before the operation starts or after it finishes, even in another tab.
 */
async function access<T>(
  dir: string,
  location: string,
  run: (key: Uint8Array | undefined) => T,
  change?: 'reset' | 'upgrade'
): Promise<T> {
  const database = await openStorage();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('values', change ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('values');
      const session = store.get(`session/${slot}`);
      const abandoned = store.get(`search-abandoned-slot/${slot}`);
      const pending = store.get(deleting(dir));
      const key = store.get(keyOf(dir));
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
      key.onsuccess = () => {
        try {
          if (abandoned.result !== undefined || typeof session.result !== 'string') {
            throw new Refused('the account has no session');
          }
          const { stores: sdkStores, recovered_search: recovered } = JSON.parse(session.result) as {
            stores?: unknown;
            recovered_search?: { stores?: unknown };
          };
          const stores = recovered ? recovered.stores : sdkStores;
          const own = typeof stores === 'string' ? `dirac-${slot}:${stores}` : `dirac-${slot}`;
          if (own !== location || indexDirectory(location) !== dir) {
            throw new Refused('another login runs');
          }
          if (pending.result !== undefined && change !== 'reset') {
            throw new Refused(DELETION_WAITS);
          }
          let bytes = key.result as Uint8Array | undefined;
          if (bytes !== undefined && !(bytes instanceof Uint8Array && bytes.length === 32)) {
            throw new Refused('the index key cannot be read');
          }
          try {
            if (change === 'reset') store.delete(deleting(dir));
            if (change === 'upgrade' && bytes === undefined) {
              bytes = crypto.getRandomValues(new Uint8Array(32));
              store.put(bytes, keyOf(dir));
            }
            result = run(bytes);
          } finally {
            bytes?.fill(0);
          }
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
    });
  } finally {
    database.close();
  }
}

/** Removes the directory `dir`, once nothing holds its files. */
async function removeDirectory(dir: string) {
  if (import.meta.env.DEV && hangDeletion) await new Promise(() => {});
  const root = await privateDirectory();
  const [parent, name] = dir.split('/');
  try {
    const directory = await root.getDirectoryHandle(parent);
    await directory.removeEntry(name, { recursive: true });
  } catch (error) {
    if ((error as DOMException)?.name !== 'NotFoundError') throw error;
  }
}

/** The indexes this worker opened. */
const openedHere = new Set<string>();

/**
 * Prepares an index under its directory lock, purging plaintext left by
 * older builds. Opening SQLite itself requires fresh authorization.
 */
async function bind(dir: string, location: string) {
  if (db && held?.dir === dir) return;
  if (held && held.dir !== dir) letGo();
  openingSince ??= Date.now();
  try {
    // In a window that denies the private file system, report that first.
    // The same window may also deny the search worker's IndexedDB access.
    await privateDirectory();
    // Refuse a retired login before waiting on a lock whose only purpose
    // now is deletion. Recheck after the lock is granted.
    await access(dir, location, () => undefined).catch((error: unknown) => {
      if (!(error instanceof Refused) || error.message !== DELETION_WAITS) throw error;
    });
    if (!held) held = { dir, release: await takeLock(dir) };
    let keyed;
    try {
      keyed = await access(dir, location, (key) => key !== undefined);
    } catch (error) {
      // Finish a reset interrupted by a crash. A worker that already
      // opened it leaves a concurrent reset to its initiator.
      if (!(error instanceof Refused) || error.message !== DELETION_WAITS || openedHere.has(dir)) {
        throw error;
      }
      await removeDirectory(dir);
      keyed = await access(dir, location, (key) => key !== undefined, 'reset');
    }
    if (!keyed) {
      await removeDirectory(dir);
      await access(dir, location, () => undefined, 'upgrade');
    }
    const open = async () => {
      const pool = await prepareTrying(dir);
      try {
        await access(dir, location, (key) => {
          if (!key) throw new Refused('the index key is gone');
          db = pool.open(key);
          boundLocation = location;
        });
      } finally {
        pool.free();
      }
    };
    try {
      await open();
    } catch (error) {
      // Only a file that cannot be read twice is told as unreadable.
      if (!String(error).includes(UNREADABLE)) throw error;
      await pause(UNREADABLE_PAUSE_MS);
      await open();
    }
    openedHere.add(dir);
  } catch (error) {
    letGo();
    throw error;
  } finally {
    openingSince = undefined;
  }
}

async function answer(port: MessagePort, ask: Ask) {
  busy(true);
  try {
    if (ask.t === 'destroy') {
      // A reset can clear the open pool in place. Sign-out only discards
      // the live connection here; the host deletes under its own lock turn.
      if (held?.dir === ask.dir) {
        try {
          if (ask.remove) {
            db?.destroy();
            db?.free();
            db = undefined;
            await removeDirectory(ask.dir);
          } else if (import.meta.env.DEV && hangDeletion) {
            await new Promise(() => {});
          }
        } finally {
          letGo();
        }
      }
      if (!holding) port.postMessage({ t: 'reply', id: ask.id, ok: true, reply: '"done"' });
    } else {
      await access(ask.dir, ask.location, (key) => {
        if (!key) throw new Refused('the index key is gone');
        if (!db) throw new Error('the index is closed');
        const result = db.handle(ask.op);
        if (ask.op === '"close"') {
          db.free();
          db = undefined;
          letGo();
        }
        // Post before the authorization transaction ends. The host drops
        // old pending replies as soon as the session is revoked.
        if (!holding) port.postMessage({ t: 'reply', id: ask.id, ok: true, reply: result });
      });
    }
  } catch (error) {
    if (error instanceof Refused) letGo();
    port.postMessage({
      t: 'reply',
      id: ask.id,
      ok: false,
      error: error instanceof Refused ? 'unavailable:busy' : String(error),
    });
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

let probe: ((ask: Ask, replyTo: MessagePort) => void) | undefined;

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
      tellTab({ t: 'asset-load-failed' });
      initFailure = error;
      failed = true;
    })
    .finally(() => {
      openingSince = undefined;
      busy(false);
    });
  const revocations = new BroadcastChannel('dirac-search-revoked');
  revocations.onmessage = ({ data }) => {
    if (data.slot !== slot) return;
    queue = queue.then(() => {
      if (held?.dir === data.dir) letGo();
    });
  };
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
      else if (String(error).includes(UNREADABLE)) why = 'unreadable';
      // A new worker may open what this one could not, but not a file a
      // newer version of the app wrote, nor one that cannot be read: this
      // one keeps answering, and the reason stays what it is.
      if (why === 'failed') failed = true;
      port.postMessage({ t: 'unavailable', why, error: String(error) });
      throw error;
    }
  };
  const enqueue = (ask: Ask, replyTo: MessagePort) => {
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
              replyTo.postMessage({ t: 'reply', id: ask.id, ok: false, error: 'unavailable:busy' });
            }
            return;
          }
        }
        await answer(replyTo, ask);
      } finally {
        busy(false);
      }
    });
  };
  // eslint-disable-next-line no-param-reassign
  port.onmessage = (event: MessageEvent<Ask>) => enqueue(event.data, port);
  if (import.meta.env.DEV) probe = enqueue;
};

const scope = globalThis as unknown as {
  onmessage:
    | ((event: MessageEvent<{ t?: string; slot?: string; ms?: number; ask?: Ask }>) => void)
    | null;
};

scope.onmessage = (event) => {
  // The tab checks that the worker is responsive. A cached handle is
  // checked through the same gate as normal requests before reading it.
  if (event.data?.t === 'ping') {
    if (failed || holding) return;
    const pong = () => tellTab({ t: 'pong', open: !!db, busy: working > 0, since: workingSince });
    if (db && boundLocation && held && working === 0) {
      const { dir } = held;
      access(dir, boundLocation, (key) => {
        if (!key) throw new Refused('the index key is gone');
        if (held?.dir === dir) db?.handle('"cuts"');
      }).then(pong, (error: unknown) => {
        if (error instanceof Refused) {
          if (held?.dir === dir && working === 0) letGo();
          pong();
        }
      });
    } else if (openingSince === undefined || Date.now() - openingSince <= OPEN_PATIENCE_MS) {
      pong();
    }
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
  if (import.meta.env.DEV && event.data?.t === 'probe' && event.data.ask && port) {
    probe?.(event.data.ask, port);
    return;
  }
  if (event.data?.t !== 'open' || typeof event.data.slot !== 'string' || !port) return;
  slot = event.data.slot;
  start(port);
};
