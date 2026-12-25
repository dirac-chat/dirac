// The script of every backend worker. The worker's name says what it runs:
// the hub, or one account. See `webTransport.ts` for the tab's side.
//
// Tabs of two builds of the app can be open at once: one loaded before a
// deployment, one after. Each build's workers are workers of their own
// (their script differs), so a worker takes a Web Lock named after what it
// runs before it starts, and only one worker of each name runs across
// builds. When the two builds speak the same protocol to their tabs, the
// older build yields: its workers stop, let go of their stores and their
// locks, and tell their tabs the newer build's script, which the tabs move
// to and go on working with. When they speak different ones, the older
// build keeps running for its tabs, and the newer build waits until they
// reload (`KEEPS_RUNNING`).

import init, { Worker as Backend, attachIndex, detachIndex, failIndex } from 'dirac-host-web';
import {
  BUILD,
  KEEPS_RUNNING,
  WAITS_FOR_CALL,
  WAITS_FOR_SENDS,
  WORKER_PROTOCOL,
  isNewer,
  versionMessage,
  type VersionMessage,
  type WorkerControl,
} from './workerControl';
import { wasmBroken, wasmTrapped } from './wasmBroken';
import { WorkerTabs } from './workerTabs';
import { WorkerYield, letOlderWorkerStop } from './workerYield';

type TabPort = {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

type WorkerScope = {
  name: string;
  onconnect?: ((event: MessageEvent) => void) | null;
  navigator: Navigator;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
};

const scope = globalThis as unknown as WorkerScope & TabPort;

/** How long a worker waits for its lock before it tells its tabs why. */
const LOCK_PATIENCE_MS = 10_000;

let backend: Backend | undefined;
/** Why the backend is not there, once that is settled. */
let failure: WorkerControl | undefined;
let nextId = 1;
/** The WebAssembly loading, then loaded. */
let loading: Promise<unknown> | undefined;
/** Tabs that connected before the backend was ready. */
const early: Array<() => void> = [];
/** Every tab, to tell them when the worker stops. */
const ports = new Set<TabPort>();
/** The tab whose port to an index worker the account uses. */
let indexTab: TabPort | undefined;
/** The build of each tab: tabs of an older build may have moved here. */
const tabBuilds = new Map<TabPort, number>();
/**
 * This build's index worker script, as a tab of this build ran it: tabs of
 * an older build that moved here run it when they come to hold the index.
 */
let indexScript: string | undefined;
const tellIndexScript = (port: TabPort) => {
  if (indexScript && tabBuilds.get(port) !== BUILD) {
    port.postMessage({ t: 'index-script', script: indexScript } satisfies WorkerControl);
  }
};

const tellTabs = (control: WorkerControl) => ports.forEach((port) => port.postMessage(control));

/**
 * Held for as long as this worker lives. The browser may end a worker (when
 * memory runs out, say) and tells no tab: each asks for this lock, and gets
 * it once the worker is gone.
 */
const lifeLock = `dirac-life-${scope.name}-${Math.random().toString(36).slice(2)}-${Date.now()}`;
let holdsLife = false;
const tellLife = (port: TabPort) => {
  if (holdsLife) port.postMessage({ t: 'alive', lock: lifeLock } satisfies WorkerControl);
};
scope.navigator.locks?.request(lifeLock, () => {
  holdsLife = true;
  ports.forEach(tellLife);
  return new Promise<void>(() => {
    // Never resolved: the lock goes with the worker.
  });
});

/**
 * A renewal of the account's session under way. The homeserver may have
 * spent the refresh token it carries, so the worker must not end before
 * its answer is stored; closing the last tab ends it. That tab asks the
 * user to stay meanwhile.
 */
let renewing = false;
const tellRenewing = () => tellTabs({ t: 'renewing', on: renewing, tabs: ports.size });

/**
 * Faults the browser suites put in the way of a room key export, to see it
 * given up (`crypto.browser.mjs`, `backend.browser.mjs`): its key
 * derivation never ends, or its answer never reaches the tab. Each happens
 * once. Never in a production build.
 */
const faults = { stallDerive: false, dropExportAnswer: false };
if (
  import.meta.env.DEV &&
  typeof BroadcastChannel !== 'undefined' &&
  scope.name.startsWith('dirac-account-')
) {
  const control = new BroadcastChannel('dirac-test-faults');
  control.onmessage = (event) => {
    const what = (event.data as { t?: string })?.t;
    if (what === 'stall-derive') faults.stallDerive = true;
    else if (what === 'drop-export-answer') faults.dropExportAnswer = true;
    else if (what === 'disarm')
      Object.assign(faults, { stallDerive: false, dropExportAnswer: false });
    else return;
    control.postMessage({ t: 'armed', what, worker: scope.name });
  };
  const { subtle } = globalThis.crypto;
  const deriveBits = subtle.deriveBits.bind(subtle);
  subtle.deriveBits = ((...args: Parameters<SubtleCrypto['deriveBits']>) => {
    if (!faults.stallDerive) return deriveBits(...args);
    faults.stallDerive = false;
    return new Promise<ArrayBuffer>(() => {
      // Never settles.
    });
  }) as SubtleCrypto['deriveBits'];
}

/**
 * Ways a worker ends, for the suite that sees its tabs start a new one
 * (`worker-gone.browser.mjs`) in browsers that let no suite end a worker.
 * `who` tells one worker from the next. Never in a production build.
 */
if (import.meta.env.DEV && typeof BroadcastChannel !== 'undefined') {
  const control = new BroadcastChannel('dirac-test-ends');
  // Modules of one function: it traps, as a panic in Rust does, or calls
  // itself until the stack runs out.
  const head = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0];
  const run = (code: number[]) => {
    const bytes = new Uint8Array([...head, ...code]);
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    (exports.f as () => void)();
  };
  const trap = () => run([10, 5, 1, 3, 0, 0, 11]);
  const overflow = () => run([10, 6, 1, 4, 0, 16, 0, 11]);
  control.onmessage = (event) => {
    const { t, worker } = event.data as { t?: string; worker?: string };
    if (!worker || !scope.name.startsWith(worker)) return;
    if (t === 'who') control.postMessage({ t: 'here', worker, life: lifeLock, tabs: ports.size });
    else if (t === 'end') scope.close();
    else if (t === 'trap') setTimeout(trap, 0);
    else if (t === 'trap-in-promise') Promise.resolve().then(trap);
    else if (t === 'overflow') setTimeout(overflow, 0);
    else if (t === 'reject') Promise.reject(new Error('of the worker’s own code'));
    else if (t === 'hang') {
      setTimeout(() => {
        for (;;);
      }, 0);
    }
  };
}

/**
 * The backend broke, or could not start: every tab hears why, and the
 * worker ends. A shared worker another tab keeps open would otherwise
 * answer every later connection with the same error, so that Retry could
 * never reach a working backend; once this one has closed, the next
 * connection under its name starts a new worker.
 */
const breakDown = (error: unknown) => {
  if (failure !== undefined) return;
  failure = { t: 'fatal', error: String((error as Error)?.message ?? error) };
  tellTabs(failure);
  early.splice(0).forEach((start) => start());
  // After the messages above have gone out.
  setTimeout(() => scope.close(), 0);
};

/** How long a shutdown for a newer build may take at most. */
const SHUTDOWN_PATIENCE_MS = 60_000;

/**
 * How long a backend that broke may still take to store a renewal of the
 * session that is under way: a slow homeserver takes its time to answer, but
 * the broken backend may never get to it.
 */
const BROKEN_RENEWAL_MS = 5 * 60_000;

/**
 * The backend broke outside a message of a tab (a panic in one of its
 * tasks), which leaves it unusable: its locks stay taken, and whatever waits
 * for them never answers. The worker ends, and its tabs start a new one; a
 * renewal of the session under way may still be stored first.
 */
let broken = false;
const endBroken = () => {
  if (broken) return;
  broken = true;
  if (renewing) setTimeout(() => scope.close(), BROKEN_RENEWAL_MS);
  else scope.close();
};
scope.addEventListener('error', (event) => {
  if (wasmBroken((event as ErrorEvent).error)) endBroken();
});
scope.addEventListener('unhandledrejection', (event) => {
  if (wasmTrapped((event as PromiseRejectionEvent).reason)) endBroken();
});

/** Gives the lock up, once the backend has let go of its stores. */
let releaseLock: (() => void) | undefined;
/** Stops waiting for the lock. */
const giveUpLock = new AbortController();

/** An older worker keeps running until a call in one of its tabs ends. */
let olderInCall = false;
/** An older worker keeps running until a message in hand in its tabs is through. */
let olderSending = false;
/** The tabs were told that this worker waits for an older one. */
let toldBlocked = false;
const tellBlocked = () => {
  if (failure !== undefined || backend) return;
  toldBlocked = true;
  tellTabs({ t: 'blocked', call: olderInCall, sends: olderSending });
};

// The builds of every worker that runs this name meet here. A worker
// announces itself only once its WebAssembly has loaded: one that cannot
// load it must not make a working older one stop.
const versions =
  typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel(`dirac-worker-version:${scope.name}`);

/** This worker's own script, which tabs of older builds may move to. */
const ownScript = (globalThis as { location?: { href?: string } }).location?.href;

/**
 * The hub and the account workers of this build meet here: the tabs leave
 * them all once one stops for a newer build (`WorkerYield.left`).
 */
const siblings =
  typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel(`dirac-workers-left:${BUILD}`);

/** The script of the newer build that this worker stops for, once known. */
let newerScript: string | undefined;

function stop(reason: WorkerControl) {
  if (failure !== undefined) return;
  failure = reason;
  tellTabs(reason);
  giveUpLock.abort();
  const stopping = backend;
  backend = undefined;
  // Leave the worker and its lock in place until any renewal is durable.
  // The homeserver may have spent the old refresh token already.
  const closeIfStuck = () => {
    if (stopping?.renewingSession()) {
      stuck = setTimeout(closeIfStuck, SHUTDOWN_PATIENCE_MS);
    } else {
      scope.close();
    }
  };
  let stuck = setTimeout(closeIfStuck, SHUTDOWN_PATIENCE_MS);
  (stopping ? stopping.shutdown() : Promise.resolve())
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(stuck);
      releaseLock?.();
      if (reason.t === 'retired') scope.close();
    });
  early.splice(0).forEach((start) => start());
}

/**
 * A newer build of the app runs, or is about to: this worker stops for it,
 * and its tabs move to the newer build's workers, or, where its script is
 * not known, cannot go on with this backend.
 */
const yielding = new WorkerYield<TabPort>({
  locks: scope.navigator.locks,
  tellNewer: (message) => versions?.postMessage(message),
  stop: () => {
    stop({ t: 'updated', script: newerScript });
    siblings?.postMessage({ script: newerScript });
  },
});
if (siblings) {
  siblings.onmessage = (event) => {
    const { script } = (event.data ?? {}) as { script?: unknown };
    if (typeof script === 'string') newerScript ??= script;
    yielding.left();
  };
}

const tabs = new WorkerTabs(scope.navigator.locks);

const attach = (port: TabPort) => {
  const id = nextId;
  nextId += 1;
  ports.add(port);
  if (renewing) tellRenewing();
  tellLife(port);
  // A tab that comes while this worker waits hears why.
  if (toldBlocked) port.postMessage({ t: 'blocked', call: olderInCall, sends: olderSending });
  let connected = false;
  /** The tab is gone, or attached again on another port. */
  let left = false;
  /** The tab's key exports under way, for `faults`. */
  const exports = new Set<number>();
  const connect = () => {
    if (failure !== undefined) {
      port.postMessage(failure);
      return;
    }
    backend?.connect(id, (down: unknown) => {
      const answer = down as { t?: string; id?: number };
      if (import.meta.env.DEV && answer?.t === 'res' && exports.delete(answer.id ?? -1)) {
        if (faults.dropExportAnswer) {
          faults.dropExportAnswer = false;
          return;
        }
      }
      port.postMessage(down);
    });
    connected = true;
  };
  const queued: unknown[] = [];
  // A file the tab hands over is kept for the command that names it; every
  // other message is the protocol's.
  const handle = (message: unknown) => {
    if (failure !== undefined || left) return;
    const file = message as { t?: string; id?: string; data?: ArrayBuffer; method?: string };
    try {
      if (file?.t === 'show-account') {
        const { account } = message as { account?: unknown };
        if (typeof account === 'string') backend?.showAccount(account);
        return;
      }
      // Lets the browser suites break a worker as a panic would; never in a
      // production build.
      if (import.meta.env.DEV && file?.t === 'req' && file.method === 'dirac.test.break') {
        throw new Error('broken on purpose by a test');
      }
      if (import.meta.env.DEV && file?.t === 'req' && file.method === 'crypto.exportKeys') {
        exports.add((message as { id: number }).id);
      }
      if (file?.t === 'file' && typeof file.id === 'string' && file.data) {
        backend?.putFile(file.id, new Uint8Array(file.data));
        return;
      }
      backend?.receive(id, message);
    } catch (error) {
      // The backend broke (a panic leaves it unusable): every tab hears of
      // it, and settles what it was waiting for.
      breakDown(error);
    }
  };

  // eslint-disable-next-line no-param-reassign
  port.onmessage = (event) => {
    const message = event.data;
    if (message?.t === 'retire' && scope.name.startsWith('dirac-account-')) {
      // The registry has dropped this slot after its removal. It will
      // never use the slot again, and the worker can give up its locks.
      stop({ t: 'retired' });
      return;
    }
    if (message?.t === 'attach') {
      // The tab holds this lock for as long as it lives. Getting it means
      // the tab is gone.
      if (typeof message.build === 'number') tabBuilds.set(port, message.build);
      tellIndexScript(port);
      tabs.attach(message.lock, () => {
        left = true;
        ports.delete(port);
        tabBuilds.delete(port);
        if (renewing) tellRenewing();
        backend?.disconnect(id);
        yielding.release(port);
        if (indexTab === port) {
          indexTab = undefined;
          detachIndex();
        }
      });
      // A tab of a newer build than this worker: only in development, where
      // a worker outlives a restart of the server with the same script.
      if (typeof message.build === 'number' && isNewer(message.build)) yielding.supersede();
      return;
    }
    if (message?.t === 'ping') {
      port.postMessage({ t: 'pong' } satisfies WorkerControl);
      return;
    }
    if (message?.t === 'broke') {
      // Firefox tells only the tabs that the stack ran out in a task.
      endBroken();
      return;
    }
    if (message?.t === 'hold') {
      yielding.hold(port);
      return;
    }
    if (message?.t === 'index-script') {
      // A tab of this build ran its index worker from this script.
      if (
        typeof message.script === 'string' &&
        tabBuilds.get(port) === BUILD &&
        indexScript !== message.script
      ) {
        indexScript = message.script;
        ports.forEach(tellIndexScript);
      }
      return;
    }
    if (message?.t === 'release') {
      yielding.release(port);
      return;
    }
    if (message?.t === 'index-lost') {
      loading
        ?.then(() => {
          if (indexTab !== port) return;
          indexTab = undefined;
          detachIndex();
        })
        .catch(() => undefined);
      return;
    }
    if (message?.t === 'index-failed') {
      loading
        ?.then(() => {
          if (indexTab && indexTab !== port) return;
          indexTab = undefined;
          failIndex();
        })
        .catch(() => undefined);
      return;
    }
    if (message?.t === 'index') {
      // The port to this account's search index, in a worker the tab
      // started (see `indexWorker.ts`).
      const [indexPort] = event.ports;
      if (indexPort)
        loading
          ?.then(() => {
            if (!ports.has(port)) {
              indexPort.close();
              return;
            }
            indexTab = port;
            attachIndex(indexPort);
          })
          .catch(() => undefined);
      return;
    }
    if (connected) handle(message);
    else queued.push(message);
  };

  const start = () => {
    if (left) return;
    connect();
    queued.splice(0).forEach(handle);
  };
  if (backend || failure !== undefined) start();
  else early.push(start);
};

if ('onconnect' in scope) {
  // A shared worker: every tab arrives as a port.
  scope.onconnect = (event) => attach((event as MessageEvent & { ports: TabPort[] }).ports[0]);
} else {
  // A dedicated worker: the one tab that made it is the port.
  attach(scope);
}

let announced = false;
if (versions) {
  versions.onmessage = (event) => {
    if (event.data?.[WAITS_FOR_CALL] === true) {
      olderInCall = true;
      tellBlocked();
      return;
    }
    if (event.data?.[WAITS_FOR_SENDS] === true) {
      olderSending = true;
      tellBlocked();
      if (scope.name.startsWith('dirac-account-')) letOlderWorkerStop(scope.navigator.locks);
      return;
    }
    if (event.data?.[KEEPS_RUNNING] === true) {
      // An older build of another protocol keeps the name for its tabs.
      olderInCall = false;
      tellBlocked();
      return;
    }
    const { build, protocol, script } = (event.data ?? {}) as Partial<VersionMessage>;
    if (typeof build !== 'number') return;
    if (isNewer(build)) {
      if (protocol === WORKER_PROTOCOL) {
        newerScript = typeof script === 'string' ? script : undefined;
        yielding.supersede();
      } else if (failure === undefined) {
        // Its tabs could not move: they keep this backend until they
        // reload, and the newer build waits.
        versions.postMessage({ [KEEPS_RUNNING]: true });
      }
    }
    // An older one that started after this: it learns of this one.
    else if (build < BUILD && announced) versions.postMessage(versionMessage(ownScript));
  };
}
const announce = () => {
  announced = true;
  versions?.postMessage(versionMessage(ownScript));
};
// The stores this worker had open were upgraded by a newer build.
// They are closed already: the worker cannot wait for a call to end.
scope.addEventListener('dirac-store-upgraded', () => yielding.supersede(true));
// The search index was made again: the tabs start a new index worker.
scope.addEventListener('dirac-index-wanted', () => tellTabs({ t: 'index-wanted' }));
// An index worker that did not answer its account's end: the tabs end it.
scope.addEventListener('dirac-index-let-go', () => {
  indexTab = undefined;
  tellTabs({ t: 'index-let-go' });
});

/**
 * Runs the backend. `alone` when no other worker can run the same account
 * meanwhile: this one holds the account's Web Lock, or is the one shared
 * worker of its name. Only then does the backend delete stores of the
 * account that it cannot tell are a login's it ran itself.
 */
const run = async (alone: boolean) => {
  if (failure !== undefined) return;
  const ready = await Backend.start(scope.name, String(BUILD), alone);
  if (failure !== undefined) {
    // Superseded while it started: it lets go of its stores before the
    // lock goes to the newer build.
    await ready.shutdown().catch(() => undefined);
    return;
  }
  backend = ready;
  // Tabs that come from now on have nothing to wait for.
  toldBlocked = false;
  ready.watchRenewals((on: boolean) => {
    if (on === renewing) return;
    renewing = on;
    tellRenewing();
    if (broken && !renewing) scope.close();
  });
};

const started = () => early.splice(0).forEach((start) => start());
/** The backend could not start: the tabs hear why, then the worker ends. */
const failed = (error: unknown, assetLoadFailed?: true) => {
  if (failure === undefined) {
    failure = { t: 'fatal', error: String((error as Error)?.message ?? error), assetLoadFailed };
    // After the tabs waiting for the start have been told (`started`).
    setTimeout(() => scope.close(), 0);
  }
};

const { locks } = scope.navigator;

/** Takes the worker's lock, and runs the backend while it holds it. */
const takeOver = () => {
  if (!locks) {
    // Without Web Locks no tab starts a worker (`claimBackend`): nothing
    // would tell two builds apart, nor two tabs' dedicated workers of the
    // same account. Kept for a worker started some other way.
    run('onconnect' in scope)
      .then(started, failed)
      .finally(started);
    return;
  }
  const blocked = setTimeout(() => {
    // Another worker of this name still runs, of a build that does not
    // yield: an older version of the app, open in another tab.
    if (!toldBlocked) tellBlocked();
  }, LOCK_PATIENCE_MS);
  locks
    .request(`dirac-worker:${scope.name}`, { signal: giveUpLock.signal }, async () => {
      clearTimeout(blocked);
      await run(true).then(started, (error) => {
        failed(error);
        started();
      });
      // Held for as long as the backend runs.
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
        if (failure !== undefined) resolve();
      });
    })
    .catch(() => {
      // Given up: a newer build took over before this one started.
      clearTimeout(blocked);
      started();
    });
};

loading = init();
loading.then(
  () => {
    if (failure !== undefined) {
      started();
      return;
    }
    announce();
    takeOver();
  },
  (error) => {
    failed(error, true);
    started();
  }
);
