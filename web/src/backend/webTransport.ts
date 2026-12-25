import type { Transport } from './client';
import { diagnostics } from '../app/utils/diagnostics';
import { AccountSummary, COMMANDS, Down, FileRef, KeyedOp, STREAMS, Up } from './protocol.gen';
import { repeatOf } from './repeat';
import { BUILD, INDEX_PORT_PROTOCOL, WorkerControl, isWorkerControl } from './workerControl';
import { stackRanOut } from './wasmBroken';

/**
 * The transport of the web app. The backend runs in workers that every tab
 * shares: one hub for the account registry, and one worker per account,
 * named by the account's slot. This routes each message to the right one.
 */

const HUB = 'dirac-hub';
const ACCOUNT_PREFIX = 'dirac-account-';
const PENDING_PREFIX = 'pending:';
/** How long a staged file is kept for a move without a request that names it. */
const UNNAMED_FILE_MS = 60_000;

/** Why a request was given up whose worker this tab had to leave. */
const UPDATED_MEANWHILE =
  'Dirac was updated in another tab while this was under way, so it may or may not have been done. Check before trying again.';
const GONE_MEANWHILE =
  'Dirac lost touch with its backend while this was on its way. It may or may not have been done.';

type RequestUp = Extract<Up, { t: 'req' }>;
/** The subscription the transport itself keeps on the `accounts` stream. */
const ACCOUNTS_SUB = 0;
/** How often the tab asks its index worker whether it still answers. */
const INDEX_BEAT_MS = 2_000;
/**
 * How long an index worker may go without a word before it counts as
 * stuck. Longer than any one request takes: the worker answers between
 * them.
 */
const INDEX_STUCK_MS = 10_000;
/**
 * How long a worker may be at one phase of work, a request of the index or
 * opening it, whether or not it answers its pings meanwhile: deleting a
 * large room, or upgrading a large index, takes longer than the pause
 * between pings, and ending the worker would only undo it and start it
 * again; but a call that never settles must not hold every request behind
 * it for ever.
 */
const INDEX_BUSY_MS = 120_000;
/**
 * How long a new index worker may take to say its first word. Until then
 * the browser is still fetching the worker's script, which a slow
 * connection shares with the account's own, much larger, backend: ending
 * the worker then only starts the download over. A script that cannot be
 * fetched or run reaches `onerror` at once; this ends only a fetch that
 * neither finishes nor fails. As long as `INDEX_BUSY_MS`, which the worker
 * has next, from its first word, to load the index's code.
 */
const INDEX_START_MS = 120_000;
// How many index workers in a row may be ended without one answering a request.
const INDEX_RESTARTS = 3;
// After immediate retries, wait before asking for the index lock again.
const INDEX_RETRY_MS = 10_000;
const INDEX_RETRY_MAX_MS = 60_000;
/**
 * How often a worker that the browser ended, or whose script did not load or
 * run, is started again within `RESTARTS_WITHIN_MS`; one that is gone or
 * fails once more has failed, or rests (`REST_MS`).
 */
const RESTARTS = 3;
const RESTARTS_WITHIN_MS = 10 * 60_000;
/**
 * How long a worker that is gone or fails once more rests before it is tried
 * again, when the app shows what it had: twice as long each time. What is
 * shown stays, and says that not all of it is loaded.
 */
const REST_MS = 2 * 60_000;
const REST_MAX_MS = 30 * 60_000;
/**
 * How long after a worker is gone a new one is started. To Chromium a worker
 * that closed itself is there a moment longer: a tab that connects then gets
 * what is left of it, and with that, keeps it.
 */
const START_AGAIN_AFTER_MS = 1_000;
/**
 * How long a worker started again may take to say that it lives, which it
 * does as its script starts; each wait is twice as long as the one before.
 */
const LIFE_WITHIN_MS = 2_000;
const LIFE_WITHIN_MAX_MS = 60_000;

/**
 * How long after an account whose worker was started again has reported its
 * start over, a report of that start may still come to the app: each stream
 * of the hub brings its own.
 */
const LATE_REPORT_MS = 5_000;

/** How long a worker that works may take to answer a `ping`. */
const PONG_WITHIN_MS = 10_000;

type Port = {
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

export type WebTransportOptions = {
  /** Called when a worker could not start its backend, or it broke. */
  onFatal?: (worker: string, error: string) => void;
  /**
   * Called when a newer version of the app, in another tab, took over, and
   * this tab cannot move to its workers: nothing more reaches the backend.
   * What the tab had is left as it was; no stream is ended for it.
   */
  onUpdated?: () => void;
  /** Called when the browser could not load a worker or its WebAssembly. */
  onAssetLoadFailure?: () => void;
  /**
   * Called when a worker cannot start yet because an older version of the
   * app, in another tab, still runs it; with `call` when that version waits
   * for a call in its tab to end. The worker starts once it lets go.
   */
  onBlocked?: (why: 'call' | 'sends' | 'older') => void;
};

/** Whether this browser can run the backend in workers shared by every tab. */
export const sharedWorkersAvailable = (): boolean => typeof SharedWorker !== 'undefined';

/** A promise that never settles: a lock held with it is held for good. */
const forever = () =>
  new Promise<void>(() => {
    // Never resolved.
  });

export class WebTransport implements Transport {
  onMessage: (down: Down) => void;

  onReattached?: () => void;

  onStreamsLost?: (subs: number[]) => void;

  private readonly ports = new Map<string, Port>();

  /** MXID to slot, as far as known. */
  private readonly slots = new Map<string, string>();

  /** The sign-in each account key runs now (`AccountSummary.signIn`). */
  private readonly signIns = new Map<string, string>();

  /** All registry keys, including pending slots which may have a worker. */
  private readonly registered = new Map<string, string>();

  /**
   * Index workers ended in a row, by slot, without any of them having
   * answered a request to its end. Past `INDEX_RESTARTS`, the tab reports
   * the failure and backs off before opening the index again.
   */
  private readonly indexRestarts = new Map<string, number>();

  /** How to end the index worker this tab runs, by slot. */
  private readonly indexRunning = new Map<string, (next?: 'again' | 'failed') => void>();

  /** Slots whose index lock this tab waits for. */
  private readonly indexQueued = new Map<string, AbortController>();

  private readonly indexRetries = new Map<string, ReturnType<typeof setTimeout>>();

  private accountsKnown = false;

  private accountsArrived!: () => void;

  /** Resolves once the account list first arrived (`accountsKnown`). */
  private readonly accountsListed = new Promise<void>((resolve) => {
    this.accountsArrived = resolve;
  });

  /** Messages for accounts whose slot is not known yet. */
  private waiting: Up[] = [];

  /** Which worker each open subscription went to. */
  private readonly subWorkers = new Map<number, string>();

  /**
   * Questions waiting for an answer, by the ID this tab gave them, with the
   * worker that asked and its ID for them there: each worker numbers its
   * own.
   */
  private readonly asks = new Map<number, { worker: string; id: number }>();

  private nextAsk = 1;

  /** The worker each request in flight went to, and the request, by its ID. */
  private readonly requests = new Map<number, { worker: string; up: RequestUp }>();

  /**
   * The files staged with a worker, by ID, until a request that names them
   * is answered: a move to a newer build's workers stages them there again
   * for the requests it asks again (`moveTo`). One that no request named
   * within `UNNAMED_FILE_MS` is let go.
   */
  private readonly staged = new Map<string, { worker: string; file: Blob; at: number }>();

  /** Workers that broke or stopped, with why: nothing reaches them any more. */
  private readonly lost = new Map<string, string>();

  /** What takes the answer of each worker asked whether it answers. */
  private readonly pings = new Map<string, () => void>();

  /** When each worker that was gone was started again. */
  private readonly restarted = new Map<string, number[]>();

  /** The workers that have answered this tab: what they brought may be on the screen. */
  private readonly answered = new Set<string>();

  /** Workers that rest before they are tried again, with why they are not there. */
  private readonly resting = new Map<string, string>();

  /**
   * Accounts whose worker was gone, by slot, and until when their start is
   * not the user's: past the longest rest, or until it is through.
   */
  private readonly anew = new Map<string, number>();

  /** Those of them whose new worker has reported that it starts the account. */
  private readonly startedAnew = new Set<string>();

  /** How many times in a row each worker rested. */
  private readonly rests = new Map<string, number>();

  /** Ends the wait for the first sign of life of each worker started again. */
  private readonly lifeAwaited = new Map<string, ReturnType<typeof setTimeout>>();

  /** Logins in flight, by request ID: their result names a new account. */
  private readonly logins = new Map<number, string>();

  private readonly tabLock = `dirac-tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;

  private nextFile = 1;

  /** Resolves when the tab holds its lock; never, where locks do not exist. */
  private readonly lockHeld: Promise<void>;

  private readonly options: WebTransportOptions;

  /** Closes the connection to each worker, by worker. */
  private readonly closers = new Map<string, () => void>();

  /**
   * The worker script of a newer build of the app that this tab moved to
   * when that build took over the workers: it speaks this build's protocol.
   * Unset while the tab uses its own build's workers.
   */
  private movedTo: string | undefined;

  /**
   * By slot, the script of the index worker of the build this tab moved to,
   * once its account worker named it: this tab runs it when it comes to
   * hold the account's index.
   */
  private readonly indexScripts = new Map<string, string>();

  private closed = false;

  /**
   * Account workers renewing their session that this tab alone keeps
   * alive: closing it would end the renewal, and with it the session.
   */
  private readonly keepsRenewing = new Set<string>();

  private readonly askToStay = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Older browsers ask only when this is set.
    // eslint-disable-next-line no-param-reassign
    event.returnValue = '';
  };

  /** Whether this tab is in a call: see `hold`. */
  private holding = false;

  constructor(options: WebTransportOptions = {}) {
    this.options = options;
    this.onMessage = () => undefined;
    // Held for as long as the tab lives. A worker asks for the same lock and
    // gets it once the tab is gone, which is how it learns to drop the tab's
    // streams: ports have no close event.
    this.lockHeld = new Promise((resolve) => {
      if (!navigator.locks) return;
      navigator.locks.request(this.tabLock, () => {
        resolve();
        return forever();
      });
    });
    this.port(HUB).postMessage({
      t: 'sub',
      id: ACCOUNTS_SUB,
      stream: 'accounts',
      params: {},
    } satisfies Up);
  }

  send(up: Up): void {
    if (this.closed) {
      this.fail(up, 'the backend stopped', 'internal');
      return;
    }
    if (up.t === 'unsub') {
      const worker = this.subWorkers.get(up.id);
      if (!worker) {
        // Still waiting for the accounts to be known: it never goes out.
        this.waiting = this.waiting.filter((queued) => queued.t !== 'sub' || queued.id !== up.id);
        return;
      }
      this.subWorkers.delete(up.id);
      this.port(worker).postMessage(up);
      return;
    }
    if (up.t === 'answer') {
      const ask = this.asks.get(up.id);
      if (!ask) return;
      this.asks.delete(up.id);
      this.port(ask.worker).postMessage({ ...up, id: ask.id } satisfies Up);
      return;
    }

    const scope = up.t === 'req' ? COMMANDS[up.method as keyof typeof COMMANDS]?.scope : undefined;
    const streamScope =
      up.t === 'sub' ? STREAMS[up.stream as keyof typeof STREAMS]?.scope : undefined;
    // Unknown names go to the hub, which answers with the error.
    const appLevel = (scope ?? streamScope ?? 'app') === 'app';

    if (appLevel) {
      this.deliver(HUB, up);
      return;
    }
    const worker = this.workerOf(up.account);
    if (worker) {
      this.deliver(worker, up);
    } else if (this.accountsKnown) {
      this.fail(up, `no account ${up.account ?? ''}`);
    } else {
      this.waiting.push(up);
    }
  }

  async stage(account: string | undefined, file: Blob, signIn?: string): Promise<FileRef> {
    // Bound before the bytes are read, and checked again once they are: a
    // slow read never lands on a worker that runs another sign-in by then.
    // A tab that just opened learns its accounts first, as `send` does.
    if (!this.accountsKnown) await this.accountsListed;
    const worker = this.workerOf(account);
    const current = () =>
      worker !== undefined &&
      !this.resting.has(worker) &&
      this.workerOf(account) === worker &&
      (signIn === undefined || account === undefined || this.signIns.get(account) === signIn);
    if (!current()) throw new Error(`no account ${account ?? ''}`);
    const data = await file.arrayBuffer();
    if (!worker || !current()) throw new Error(`the sign-in of ${account ?? ''} is over`);
    // Named after the tab, so that two tabs never give the same name.
    const id = `${this.tabLock}-${this.nextFile}`;
    this.nextFile += 1;
    // The bytes move to the worker instead of being copied. The message is
    // handled before any command sent after it.
    this.port(worker).postMessage({ t: 'file', id, data }, [data]);
    this.letGoOfUnnamedFiles();
    this.staged.set(id, { worker, file, at: Date.now() });
    return { id };
  }

  /** The staged files `up` names. */
  private filesOf(up: RequestUp): string[] {
    const found: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([key, inner]) => {
          if (key === 'id' && typeof inner === 'string' && this.staged.has(inner)) {
            found.push(inner);
          } else walk(inner);
        });
      }
    };
    walk(up.params);
    return found;
  }

  private letGoOfUnnamedFiles() {
    const named = new Set(Array.from(this.requests.values()).flatMap(({ up }) => this.filesOf(up)));
    const before = Date.now() - UNNAMED_FILE_MS;
    Array.from(this.staged)
      .filter(([id, { at }]) => at < before && !named.has(id))
      .forEach(([id]) => this.staged.delete(id));
  }

  /** The request `id` is answered or given up: what it held is let go. */
  private settle(id: number) {
    const request = this.requests.get(id);
    if (request) this.filesOf(request.up).forEach((file) => this.staged.delete(file));
    this.requests.delete(id);
    this.logins.delete(id);
  }

  private workerOf(account: string | undefined): string | undefined {
    if (!account) return undefined;
    if (account.startsWith(PENDING_PREFIX)) {
      return ACCOUNT_PREFIX + account.slice(PENDING_PREFIX.length);
    }
    const slot = this.slots.get(account);
    return slot ? ACCOUNT_PREFIX + slot : undefined;
  }

  private deliver(worker: string, up: Up) {
    const lost = this.lost.get(worker);
    if (lost !== undefined) {
      this.fail(up, lost, 'internal');
      return;
    }
    // A stream opens once the worker is back; what is asked now is not left
    // waiting for minutes.
    const resting = this.resting.get(worker);
    if (up.t === 'req' && resting !== undefined) {
      this.fail(up, resting, 'internal');
      return;
    }
    if (up.t === 'sub') this.subWorkers.set(up.id, worker);
    if (up.t === 'req') this.requests.set(up.id, { worker, up });
    if (
      up.t === 'req' &&
      (up.method === 'auth.loginPassword' ||
        up.method === 'auth.loginToken' ||
        up.method === 'auth.register')
    ) {
      this.logins.set(up.id, worker.slice(ACCOUNT_PREFIX.length));
    }
    try {
      this.port(worker).postMessage(up);
    } catch (error) {
      // Never went out: nothing comes back for it.
      if (up.t === 'sub') this.subWorkers.delete(up.id);
      if (up.t === 'req') this.forget(up.id);
      this.fail(up, `could not reach the backend: ${String(error)}`, 'internal');
    }
  }

  forget(id: number): void {
    this.waiting = this.waiting.filter((up) => up.t !== 'req' || up.id !== id);
    this.settle(id);
  }

  private fail(up: Up, message: string, code: 'not_found' | 'internal' = 'not_found') {
    const error = { code, message };
    if (up.t === 'req') this.onMessage({ t: 'res', id: up.id, ok: false, error });
    else if (up.t === 'sub') this.onMessage({ t: 'end', sub: up.id, error });
  }

  /** The port to the worker, which starts `startsIn` milliseconds from now if none runs. */
  private port(worker: string, startsIn = 0): Port {
    const existing = this.ports.get(worker);
    if (existing) return existing;

    // Only the worker's current port is heard: one this tab moved away
    // from may still have messages on their way.
    let port: Port | undefined;
    const current = () => port !== undefined && this.ports.get(worker) === port;
    // Whether it said that it lives.
    let alive = false;
    const onMessage = (event: MessageEvent<Down | WorkerControl>) => {
      if (!current()) return;
      if (event.data?.t === 'alive') alive = true;
      this.receive(worker, event.data);
    };
    // The worker's script could not load or run: another is started, as for
    // one that is gone. Some browsers also report an error of a worker that
    // runs; whether that one is gone, its lock says (`followLife`). One whose
    // stack ran out may not know: Firefox tells only the tabs.
    const onError = (event?: { message?: string }) => {
      diagnostics.note('worker-failed');
      if (current() && alive && stackRanOut(event?.message)) port?.postMessage({ t: 'broke' });
      if (!current() || alive || this.closed || this.lost.has(worker)) return;
      this.startAgain(worker, 'the worker failed', true);
    };
    const connect = (): Port => {
      if (sharedWorkersAvailable()) {
        // The name differs per worker, which Vite cannot analyze; the worker
        // script itself is still bundled. A tab that moved to a newer build's
        // workers reaches them by that build's script.
        const shared = this.movedTo
          ? new SharedWorker(this.movedTo, { type: 'module', name: worker })
          : new SharedWorker(
              new URL('./worker.ts', import.meta.url),
              /* @vite-ignore */ { type: 'module', name: worker }
            );
        shared.port.onmessage = onMessage;
        shared.onerror = onError;
        this.closers.set(worker, () => shared.port.close());
        return shared.port;
      }
      // Without shared workers this tab runs the backend alone; the caller
      // makes sure no second tab does (see `claimBackend`).
      const dedicated = new Worker(
        new URL('./worker.ts', import.meta.url),
        /* @vite-ignore */ { type: 'module', name: worker }
      );
      dedicated.onmessage = onMessage;
      dedicated.onerror = onError;
      this.closers.set(worker, () => dedicated.terminate());
      return dedicated;
    };
    port = startsIn > 0 ? this.connectLater(worker, connect, startsIn) : connect();
    const opened = port;
    // Only once the tab holds its lock: a worker that asked for it earlier
    // would get it at once and take the tab for gone.
    this.lockHeld.then(() => {
      if (this.ports.get(worker) !== opened) return;
      // Before it attaches: the port this one may take the place of lets go.
      if (this.holding) opened.postMessage({ t: 'hold' });
      opened.postMessage({ t: 'attach', lock: this.tabLock, build: BUILD });
    });
    this.ports.set(worker, opened);
    // The search index runs in a worker of the account worker's own build:
    // a tab that moved to a newer build's workers leaves it to that build's
    // tabs.
    if (worker.startsWith(ACCOUNT_PREFIX) && !this.movedTo)
      this.startIndex(worker.slice(ACCOUNT_PREFIX.length), opened);
    return opened;
  }

  /** A port that connects after `ms`, and keeps until then what it is given. */
  private connectLater(worker: string, connect: () => Port, ms: number): Port {
    let connected: Port | undefined;
    const kept: Array<Parameters<Port['postMessage']>> = [];
    const timer = setTimeout(() => {
      this.resting.delete(worker);
      if (this.lost.has(worker)) return;
      connected = connect();
      const port = connected;
      kept.splice(0).forEach((message) => port.postMessage(...message));
    }, ms);
    this.closers.set(worker, () => clearTimeout(timer));
    return {
      postMessage: (...message) => {
        if (connected) connected.postMessage(...message);
        else kept.push(message);
      },
    };
  }

  /**
   * Asks every worker of this tab to keep running while it is in a call,
   * also when a newer build of the app starts in another tab, or lets them
   * go again. A worker stops for the newer build once no tab holds it.
   */
  hold(holding: boolean): void {
    if (this.closed || this.holding === holding) return;
    this.holding = holding;
    this.ports.forEach((port) => port.postMessage({ t: holding ? 'hold' : 'release' }));
  }

  /**
   * A stream waits long for its first answer: whether its worker answers at
   * all is noted. One that hangs cannot be ended from here.
   */
  check(): void {
    if (this.closed) return;
    this.ports.forEach((port, worker) => {
      if (this.lost.has(worker) || this.resting.has(worker) || this.pings.has(worker)) return;
      const asked = Date.now();
      const hub = worker === HUB;
      const timer = setTimeout(() => diagnostics.note('worker-hangs', { hub }), PONG_WITHIN_MS);
      this.pings.set(worker, () => {
        clearTimeout(timer);
        this.pings.delete(worker);
        diagnostics.note('worker-answers', { hub, ms: Date.now() - asked });
      });
      port.postMessage({ t: 'ping' });
    });
  }

  startsAnew(slot: string): boolean {
    return Date.now() < (this.anew.get(slot) ?? 0);
  }

  /** The user asks for what has not loaded: a worker that rests is tried now. */
  hurry(): void {
    if (this.closed) return;
    Array.from(this.resting.keys()).forEach((worker) => {
      this.restarted.set(worker, Array(RESTARTS).fill(Date.now()));
      this.replace(worker, LIFE_WITHIN_MS);
    });
  }

  showAccount(account: string): void {
    if (!this.closed) this.port(HUB).postMessage({ t: 'show-account', account });
  }

  /**
   * Starts the worker that holds the account's search index, if this tab is
   * the one to: of all the tabs, the one holding the account's index lock.
   * When it closes, the lock passes to another tab, which starts the worker
   * anew. The account's worker gets a port to it.
   */
  private startIndex(slot: string, port: Port) {
    if (this.closed || this.lost.has(ACCOUNT_PREFIX + slot)) return;
    if (
      !navigator.locks ||
      typeof Worker === 'undefined' ||
      typeof MessageChannel === 'undefined'
    ) {
      port.postMessage({ t: 'index-failed' });
      return;
    }
    const queued = new AbortController();
    this.indexQueued.set(slot, queued);
    const lock = `dirac-index-${slot}`;
    const starting = navigator.locks.request(lock, { signal: queued.signal }, () => {
      if (this.indexQueued.get(slot) !== queued) return undefined;
      const channel = new MessageChannel();
      // A tab that moved to a newer build's workers runs that build's index
      // worker: it speaks to them.
      const movedScript = this.movedTo ? this.indexScripts.get(slot) : undefined;
      if (this.movedTo && !movedScript) {
        this.indexQueued.delete(slot);
        return undefined;
      }
      const index = movedScript
        ? new Worker(movedScript, { type: 'module', name: `dirac-index-${slot}` })
        : new Worker(
            new URL('./indexWorker.ts', import.meta.url),
            /* @vite-ignore */ { type: 'module', name: `dirac-index-${slot}` }
          );
      // The browser suites reach the index workers to break them; never in
      // a production build.
      if (import.meta.env?.DEV) {
        globalThis.diracIndexWorkers ??= new Map();
        globalThis.diracIndexWorkers.set(slot, index);
        if (globalThis.diracIndexBreakOnStart) index.postMessage({ t: 'crash' });
      }
      try {
        index.postMessage({ t: 'open', slot }, [channel.port1]);
        port.postMessage({ t: 'index' }, [channel.port2]);
      } catch (error) {
        index.terminate();
        throw error;
      }
      this.indexQueued.delete(slot);
      // Held while this tab runs the backend, and while the account's
      // worker runs; let go when either stops. A worker that broke, or
      // stopped answering, is ended and the lock asked for again: this tab
      // or another starts a new one, and the account's worker asks it
      // what the old one left unanswered.
      return new Promise<void>((resolve) => {
        let heard = Date.now();
        let release: (next?: 'again' | 'failed') => void;
        // Whether the worker said anything yet: its script runs.
        let started = false;
        // Since when the worker is at the phase of work under way, as it
        // says; `undefined` while it is idle.
        let workingSince: number | undefined;
        // A worker that stopped is ended. The next one is asked what it
        // left, with a pause after the immediate retries run out.
        const replace = () => {
          if (this.indexRunning.get(slot) !== release) return;
          const restarts = this.indexRestarts.get(slot) ?? 0;
          diagnostics.note('index-worker-replaced');
          if (restarts < INDEX_RESTARTS) {
            this.indexRestarts.set(slot, restarts + 1);
            release('again');
          } else release('failed');
        };
        const beat = setInterval(() => {
          const now = Date.now();
          // Alive is not enough: busy past its deadline is stuck too.
          const tooLong = workingSince !== undefined && now - workingSince > INDEX_BUSY_MS;
          let patience = workingSince !== undefined ? INDEX_BUSY_MS : INDEX_STUCK_MS;
          if (!started) patience = INDEX_START_MS;
          const silent = now - heard > patience;
          if (tooLong || silent) replace();
          else index.postMessage({ t: 'ping' });
        }, INDEX_BEAT_MS);
        release = (next?: 'again' | 'failed') => {
          if (this.indexRunning.get(slot) !== release) return;
          this.indexRunning.delete(slot);
          clearInterval(beat);
          index.terminate();
          // The account's worker answers searches at once meanwhile, or
          // says the index failed.
          resolve();
          if (next === 'again') {
            port.postMessage({ t: 'index-lost' });
            this.startIndex(slot, port);
          }
          if (next === 'failed') this.retryIndex(slot, port);
        };
        this.indexRunning.set(slot, release);
        // Only a pong says the index answers: the worker sends one once a
        // query of the index went through, or while it holds no index.
        index.onmessage = (
          event: MessageEvent<{
            t?: string;
            open?: boolean;
            on?: boolean;
            busy?: boolean;
            since?: number;
          }>
        ) => {
          if (this.indexRunning.get(slot) !== release) return;
          // Which script it runs, before anything else: the account worker
          // hands it to tabs of older builds that moved to it. Not yet a
          // sign that the index's code loads.
          if (event.data?.t === 'script') {
            const { script, protocol } = event.data as { script?: unknown; protocol?: unknown };
            if (!this.movedTo && typeof script === 'string' && protocol === INDEX_PORT_PROTOCOL) {
              port.postMessage({ t: 'index-script', script });
            }
            return;
          }
          started = true;
          // The worker's clock is this tab's: `since` compares with `now`.
          const since = (on?: boolean) =>
            on ? event.data.since ?? workingSince ?? Date.now() : undefined;
          if (event.data?.t === 'busy') {
            heard = Date.now();
            workingSince = since(event.data.on);
          }
          if (event.data?.t === 'pong') {
            heard = Date.now();
            workingSince = since(event.data.busy);
          }
          // Only a request that went through to its end resets the count:
          // a worker that opens the index and then hangs on the request
          // asked again of it is not replaced forever.
          if (event.data?.t === 'answered') {
            heard = Date.now();
            this.indexRestarts.delete(slot);
          }
          if (event.data?.t === 'ended') release();
          if (event.data?.t === 'asset-load-failed') this.options.onAssetLoadFailure?.();
        };
        index.onerror = () => {
          if (this.indexRunning.get(slot) !== release) return;
          this.options.onAssetLoadFailure?.();
          replace();
        };
      });
    });
    starting.catch(() => {
      if (this.indexQueued.get(slot) !== queued) return;
      this.indexQueued.delete(slot);
      this.retryIndex(slot, port);
    });
  }

  private retryIndex(slot: string, port: Port) {
    if (this.closed || this.lost.has(ACCOUNT_PREFIX + slot)) return;
    const restarts = Math.max(this.indexRestarts.get(slot) ?? 0, INDEX_RESTARTS) + 1;
    this.indexRestarts.set(slot, restarts);
    const delay = Math.min(
      INDEX_RETRY_MAX_MS,
      INDEX_RETRY_MS * 2 ** (restarts - INDEX_RESTARTS - 1)
    );
    this.indexRetries.set(
      slot,
      setTimeout(() => {
        this.indexRetries.delete(slot);
        this.startIndex(slot, port);
      }, delay)
    );
    port.postMessage({ t: 'index-failed' });
  }

  private cancelIndexRetry(slot: string) {
    clearTimeout(this.indexRetries.get(slot));
    this.indexRetries.delete(slot);
  }

  private stopIndex(slot: string) {
    this.cancelIndexRetry(slot);
    const queued = this.indexQueued.get(slot);
    this.indexQueued.delete(slot);
    queued?.abort();
    this.indexRunning.get(slot)?.();
  }

  /**
   * Starts a new index worker for `slot`, its index made again: this tab's,
   * if it runs one, is replaced; if it gave the index up, it asks again.
   */
  private wantIndex(slot: string) {
    this.cancelIndexRetry(slot);
    this.indexRestarts.delete(slot);
    const running = this.indexRunning.get(slot);
    if (running) {
      running('again');
      return;
    }
    const port = this.ports.get(`${ACCOUNT_PREFIX}${slot}`);
    if (!this.indexQueued.has(slot) && port) this.startIndex(slot, port);
  }

  /**
   * Lets go of every worker: what this tab waits for is settled, and
   * nothing more is sent or heard.
   */
  close(): void {
    if (this.closed) return;
    // A tab that lets go in a call no longer keeps the workers from a newer
    // build.
    this.hold(false);
    [HUB, ...this.ports.keys()].forEach((each) => this.lose(each, 'the backend stopped'));
    // What waited for the accounts to be known never went out.
    this.waiting.splice(0).forEach((up) => this.fail(up, 'the backend stopped', 'internal'));
    this.closed = true;
    this.lifeAwaited.forEach((timer) => clearTimeout(timer));
    this.closers.forEach((closePort) => closePort());
    this.closers.clear();
    // Nothing more is heard, so nothing would ever stop the asking.
    if (this.keepsRenewing.size > 0) {
      this.keepsRenewing.clear();
      globalThis.removeEventListener?.('beforeunload', this.askToStay);
    }
  }

  private receive(worker: string, message: Down | WorkerControl) {
    if (this.closed) return;
    if (isWorkerControl(message)) {
      this.control(worker, message);
      return;
    }
    if (this.lost.has(worker)) return;
    this.answered.add(worker);
    if (worker === HUB && (message.t === 'snap' || message.t === 'diff')) {
      if (message.sub === ACCOUNTS_SUB) {
        this.trackAccounts(message);
        return;
      }
    }
    if (message.t === 'res') {
      const slot = this.logins.get(message.id);
      this.settle(message.id);
      if (slot !== undefined) {
        this.logins.delete(message.id);
        // The account's key is its MXID from here on; the hub learns of it
        // a moment later, and the UI may use it at once.
        const result = message.ok
          ? (message.result as { account?: string; signedIn?: boolean; switched?: boolean } | null)
          : undefined;
        // A registration may leave the slot a blank login, and so does a
        // login that switched to an account on another slot, which the
        // hub has named already.
        const account =
          result?.signedIn === false || result?.switched ? undefined : result?.account;
        if (account) this.slots.set(account, slot);
      }
    }
    if (message.t === 'end') this.subWorkers.delete(message.sub);
    if (message.t === 'ask' || message.t === 'unask') {
      this.relayAsk(worker, message);
      return;
    }
    this.onMessage(message);
  }

  private control(worker: string, control: WorkerControl) {
    switch (control.t) {
      case 'fatal':
        if (this.isShown(worker)) {
          this.startAgain(worker, control.error, control.assetLoadFailed);
          break;
        }
        if (control.assetLoadFailed) this.options.onAssetLoadFailure?.();
        this.lose(worker, `the backend stopped: ${control.error}`);
        this.options.onFatal?.(worker, control.error);
        break;
      case 'updated':
        // Every worker of this build stops for the newer one. A newer build
        // that speaks this build's protocol takes this tab on; otherwise
        // nothing more reaches the backend, and what the tab shows stays.
        if (control.script && sharedWorkersAvailable()) {
          this.moveTo(control.script);
          break;
        }
        [HUB, ...this.ports.keys()].forEach((each) =>
          this.lose(each, 'Dirac was updated in another tab. Reload this tab to go on.', true)
        );
        this.options.onUpdated?.();
        break;
      case 'retired':
        this.lose(worker, 'the account was removed');
        break;
      case 'blocked':
        this.options.onBlocked?.(
          // eslint-disable-next-line no-nested-ternary
          control.call === true ? 'call' : control.sends === true ? 'sends' : 'older'
        );
        break;
      case 'index-script':
        // The index worker of the build this tab moved to: this tab may now
        // come to hold the account's index, as any tab of that build.
        if (this.movedTo && worker.startsWith(ACCOUNT_PREFIX)) {
          const slot = worker.slice(ACCOUNT_PREFIX.length);
          const known = this.indexScripts.get(slot);
          this.indexScripts.set(slot, control.script);
          const port = this.ports.get(worker);
          if (
            port &&
            known !== control.script &&
            !this.indexRunning.has(slot) &&
            !this.indexQueued.has(slot)
          )
            this.startIndex(slot, port);
        }
        break;
      case 'pong':
        this.pings.get(worker)?.();
        break;
      case 'alive':
        this.followLife(worker, control.lock);
        break;
      case 'index-wanted':
        if (worker.startsWith(ACCOUNT_PREFIX)) this.wantIndex(worker.slice(ACCOUNT_PREFIX.length));
        break;
      case 'index-let-go':
        if (worker.startsWith(ACCOUNT_PREFIX)) {
          this.stopIndex(worker.slice(ACCOUNT_PREFIX.length));
        }
        break;
      case 'renewing':
        // Also from a worker this tab has let go of: it lives on until the
        // renewal is stored, as long as a tab does.
        this.keepRenewing(worker, control.on && control.tabs <= 1);
        break;
      default:
    }
  }

  private keepRenewing(worker: string, keeps: boolean) {
    const asked = this.keepsRenewing.size > 0;
    if (keeps) this.keepsRenewing.add(worker);
    else this.keepsRenewing.delete(worker);
    const ask = this.keepsRenewing.size > 0;
    if (ask && !asked) globalThis.addEventListener?.('beforeunload', this.askToStay);
    if (!ask && asked) globalThis.removeEventListener?.('beforeunload', this.askToStay);
  }

  /**
   * A newer build of the app, which speaks this build's protocol, took the
   * workers over: this tab moves to that build's workers and goes on. The
   * streams open again on them (`onReattached`), each with a fresh snapshot
   * applied over what the tab shows. A request the old workers had not
   * answered is asked again of the new ones, under the same ID, when it
   * reads or may be done twice (`repeatOf`), with the files it names staged
   * there again; any other may or may not have been done, and fails saying
   * so. The search index is left to the tabs of the newer build.
   */
  private moveTo(script: string) {
    if (this.closed || this.movedTo === script) return;
    diagnostics.note('workers-moved');
    this.movedTo = script;
    const workers = Array.from(this.ports.keys()).filter((each) => !this.lost.has(each));
    this.connectAgain(workers, UPDATED_MEANWHILE);
    // The client opens its streams again, and drops its questions.
    this.onReattached?.();
  }

  /**
   * Leaves the ports of `workers` for new ones. What they had not answered
   * is asked again there, or given up with `why`; returns the streams and
   * the questions that went with them, for the client.
   */
  private connectAgain(
    workers: string[],
    why: string,
    startsIn = 0
  ): { subs: number[]; asks: number[] } {
    workers.forEach((worker) => {
      if (worker.startsWith(ACCOUNT_PREFIX)) {
        const slot = worker.slice(ACCOUNT_PREFIX.length);
        this.stopIndex(slot);
        // The new worker names it again.
        this.indexScripts.delete(slot);
      }
      this.ports.delete(worker);
      this.pings.delete(worker);
      this.resting.delete(worker);
      this.closers.get(worker)?.();
      this.closers.delete(worker);
    });
    this.giveUpOnce(workers, why);
    const again = Array.from(this.requests.values())
      .filter(({ worker }) => workers.includes(worker))
      .map(({ up }) => up);
    const subs = Array.from(this.subWorkers)
      .filter(([, to]) => workers.includes(to))
      .map(([sub]) => sub);
    subs.forEach((sub) => this.subWorkers.delete(sub));
    const asks = Array.from(this.asks)
      .filter(([, ask]) => workers.includes(ask.worker))
      .map(([id]) => id);
    asks.forEach((id) => this.asks.delete(id));
    workers.forEach((worker) => this.port(worker, startsIn));
    if (workers.includes(HUB)) {
      this.port(HUB).postMessage({
        t: 'sub',
        id: ACCOUNTS_SUB,
        stream: 'accounts',
        params: {},
      } satisfies Up);
    }
    this.askAgain(again, workers, why);
    return { subs, asks };
  }

  /**
   * Learns when the worker is gone: it holds `lock` for as long as it lives.
   * The browser ends a worker without a word (when memory runs out, say);
   * what is on the screen then stays as it was, nothing new comes, and
   * nothing that is asked is answered. A new worker is started in its place,
   * and what this tab had open on the old one opens there.
   */
  private followLife(worker: string, lock: string) {
    const port = this.ports.get(worker);
    clearTimeout(this.lifeAwaited.get(worker));
    this.lifeAwaited.delete(worker);
    navigator.locks
      ?.request(lock, { mode: 'shared' }, () => {
        if (this.closed || this.ports.get(worker) !== port || this.lost.has(worker)) return;
        this.startAgain(worker, 'its worker ended');
      })
      .catch(() => undefined);
  }

  /**
   * Whether the app may show what the worker had, or what other accounts'
   * workers have: a failure of this one then takes nothing off the screen.
   */
  private isShown(worker: string): boolean {
    return (
      this.answered.has(worker) ||
      (worker !== HUB && Array.from(this.answered).some((each) => each !== HUB))
    );
  }

  /** `assets` when the worker's script or its WebAssembly did not load. */
  private startAgain(worker: string, why: string, assets = false) {
    const lately = (this.restarted.get(worker) ?? []).filter(
      (at) => at > Date.now() - RESTARTS_WITHIN_MS
    );
    diagnostics.note('worker-gone', { hub: worker === HUB, lately: lately.length });
    if (lately.length === 0) this.rests.delete(worker);
    if (worker !== HUB) {
      const until = Date.now() + REST_MAX_MS + RESTARTS_WITHIN_MS;
      this.anew.set(worker.slice(ACCOUNT_PREFIX.length), until);
    }
    // A renewal it had under way went with it; one that lives says so again.
    this.keepRenewing(worker, false);
    if (lately.length < RESTARTS) {
      this.restarted.set(worker, [...lately, Date.now()]);
      this.replace(worker, LIFE_WITHIN_MS);
      return;
    }
    if (assets) this.options.onAssetLoadFailure?.();
    if (this.isShown(worker)) {
      this.rest(worker, `the backend stopped: ${why}`);
      return;
    }
    this.lose(worker, `the backend stopped: ${why}`);
    this.options.onFatal?.(worker, why);
  }

  /** Tries the worker again only after a pause: `why` answers what is asked of it until then. */
  private rest(worker: string, why: string) {
    const rests = this.rests.get(worker) ?? 0;
    this.rests.set(worker, rests + 1);
    const pause = Math.min(REST_MS * 2 ** rests, REST_MAX_MS);
    diagnostics.note('worker-rests', { hub: worker === HUB, ms: pause });
    // If it is gone soon after that as well, it rests again at once.
    this.restarted.set(worker, Array(RESTARTS).fill(Date.now() + pause));
    // What may be done twice was not answered; the rest may have been done.
    this.giveUpOnce([worker], GONE_MEANWHILE);
    this.failRequests(worker, { code: 'internal', message: why });
    this.replace(worker, LIFE_WITHIN_MS, { ms: pause, why });
  }

  /** Gives up what was asked of the workers and may have been done, but not done twice. */
  private giveUpOnce(workers: string[], why: string) {
    Array.from(this.requests)
      .filter(
        ([, { worker, up }]) =>
          workers.includes(worker) && repeatOf(up.method, up.params) === 'once'
      )
      .forEach(([id]) => {
        this.settle(id);
        this.giveUp(id, why);
      });
  }

  /** Nothing answers any more what was asked of the worker. */
  private failRequests(worker: string, error: { code: 'internal'; message: string }) {
    Array.from(this.requests)
      .filter(([, request]) => request.worker === worker)
      .forEach(([id]) => {
        this.settle(id);
        this.onMessage({ t: 'res', id, ok: false, error });
      });
  }

  /**
   * Starts a new worker in the place of one that is gone, until one lives;
   * with `rest` only after so many milliseconds, and until then `why` answers
   * what is asked of it.
   */
  private replace(worker: string, patience: number, rest?: { ms: number; why: string }) {
    const startsIn = rest?.ms ?? START_AGAIN_AFTER_MS;
    const { subs, asks } = this.connectAgain([worker], GONE_MEANWHILE, startsIn);
    if (rest) this.resting.set(worker, rest.why);
    const port = this.ports.get(worker);
    clearTimeout(this.lifeAwaited.get(worker));
    this.lifeAwaited.set(
      worker,
      setTimeout(() => {
        this.lifeAwaited.delete(worker);
        if (this.closed || this.ports.get(worker) !== port || this.lost.has(worker)) return;
        diagnostics.note('worker-not-started', { hub: worker === HUB, waitedMs: patience });
        this.replace(worker, Math.min(patience * 2, LIFE_WITHIN_MAX_MS));
      }, startsIn + patience)
    );
    asks.forEach((id) => this.onMessage({ t: 'unask', id }));
    this.onStreamsLost?.(subs);
  }

  /** A request that cannot be asked again on a new worker: it may have been done. */
  private giveUp(id: number, message: string) {
    this.onMessage({ t: 'res', id, ok: false, error: { code: 'network', message } });
  }

  /**
   * Asks the requests of a move again, of the workers they went to, once
   * the files staged with those are staged again: each port takes a file
   * before a command sent after it. A later move asks them itself.
   */
  private askAgain(again: RequestUp[], workers: string[], why: string) {
    const ports = new Map(workers.map((worker) => [worker, this.ports.get(worker)]));
    const left = (worker: string) => this.closed || this.ports.get(worker) !== ports.get(worker);
    const files = Array.from(this.staged).filter(([, { worker }]) => workers.includes(worker));
    const ask = (failed: Set<string>) => {
      again.forEach((up) => {
        const request = this.requests.get(up.id);
        if (!request || left(request.worker)) return;
        if (this.filesOf(up).some((file) => failed.has(file))) {
          this.settle(up.id);
          this.giveUp(up.id, why);
          return;
        }
        this.deliver(request.worker, up);
      });
    };
    if (files.length === 0) {
      ask(new Set());
      return;
    }
    Promise.all(
      files.map(async ([id, { worker, file }]) => {
        try {
          const data = await file.arrayBuffer();
          if (left(worker)) return undefined;
          this.port(worker).postMessage({ t: 'file', id, data }, [data]);
          return undefined;
        } catch {
          return id;
        }
      })
    ).then((results) => ask(new Set(results.filter((id): id is string => id !== undefined))));
  }

  /**
   * A worker broke or stopped: whatever this tab waits for from it is
   * settled at once, and nothing is sent to it any more. `quiet` when the
   * tab keeps what its streams showed: they are left without an end.
   */
  private lose(worker: string, message: string, quiet = false) {
    if (this.lost.has(worker)) return;
    this.lost.set(worker, message);
    if (worker.startsWith(ACCOUNT_PREFIX)) this.stopIndex(worker.slice(ACCOUNT_PREFIX.length));
    const error = { code: 'internal' as const, message };
    this.failRequests(worker, error);
    Array.from(this.subWorkers)
      .filter(([, to]) => to === worker)
      .forEach(([sub]) => {
        this.subWorkers.delete(sub);
        if (!quiet) this.onMessage({ t: 'end', sub, error });
      });
    Array.from(this.asks)
      .filter(([, ask]) => ask.worker === worker)
      .forEach(([id]) => {
        this.asks.delete(id);
        this.onMessage({ t: 'unask', id });
      });
  }

  private relayAsk(worker: string, message: Extract<Down, { t: 'ask' | 'unask' }>) {
    if (message.t === 'ask') {
      const id = this.nextAsk;
      this.nextAsk += 1;
      this.asks.set(id, { worker, id: message.id });
      this.onMessage({ ...message, id });
      return;
    }
    const entry = Array.from(this.asks).find(
      ([, ask]) => ask.worker === worker && ask.id === message.id
    );
    if (!entry) return;
    this.asks.delete(entry[0]);
    this.onMessage({ t: 'unask', id: entry[0] });
  }

  private trackAccounts(message: Extract<Down, { t: 'snap' | 'diff' }>) {
    const previouslyListed = new Set(this.registered.values());
    const learn = (summary: AccountSummary) => {
      const moved = this.slots.get(summary.account) !== summary.slot;
      if (summary.phase !== 'restoring' && this.startedAnew.delete(summary.slot)) {
        this.anew.set(summary.slot, Date.now() + LATE_REPORT_MS);
      } else if (summary.phase === 'restoring' && this.startsAnew(summary.slot)) {
        this.startedAnew.add(summary.slot);
      }
      this.registered.set(summary.account, summary.slot);
      // By the registry's key, never by the user a worker reports: a slot
      // whose login switched to another account may still name that user,
      // and is not where its requests go.
      if (!summary.account.startsWith(PENDING_PREFIX)) {
        this.slots.set(summary.account, summary.slot);
      }
      // A hub that just started lists an account before it knows its sign-in:
      // the one known goes on (`keepAccounts`).
      if (summary.signIn) this.signIns.set(summary.account, summary.signIn);
      else if (moved || summary.phase !== 'restoring') this.signIns.delete(summary.account);
      // Every account syncs while any tab is open, whichever one a tab shows.
      if (summary.phase !== 'pending') this.port(ACCOUNT_PREFIX + summary.slot);
    };
    if (message.t === 'snap') {
      this.registered.clear();
      (message.data as AccountSummary[]).forEach(learn);
    } else {
      (message.ops as Array<KeyedOp<AccountSummary>>).forEach((op) => {
        if (op.op === 'upsert') learn(op.value);
        else {
          this.slots.delete(op.key);
          this.signIns.delete(op.key);
          this.registered.delete(op.key);
        }
      });
    }
    // A login can replace the pending key with the user's key in this
    // batch. The slot goes only when the whole batch no longer lists it.
    const listed = new Set(this.registered.values());
    previouslyListed.forEach((slot) => {
      if (listed.has(slot)) return;
      const worker = ACCOUNT_PREFIX + slot;
      this.ports.get(worker)?.postMessage({ t: 'retire' });
      this.lose(worker, 'the account was removed');
    });
    if (!this.accountsKnown) {
      this.accountsKnown = true;
      this.accountsArrived();
      const { waiting } = this;
      this.waiting = [];
      waiting.forEach((up) => this.send(up));
    }
  }
}

/**
 * Whether this tab may run the backend: `mine` when it does, `taken` when
 * another tab already does, `unsupported` when this browser has no Web
 * Locks. Without them, two tabs' dedicated workers would each run an
 * account, and each renew its sign-in in turn with a token the other already
 * used; and even with shared workers, an older build's worker and a newer
 * one's would run the same account at once (a shared worker is one per
 * script), each writing to its stores and each finding there what the other
 * wrote. Every browser the build is made for has Web Locks.
 */
export type BackendClaim = 'mine' | 'taken' | 'unsupported';

/** This tab's claim on the backend, once it has one. */
let claimed: Promise<BackendClaim> | undefined;

/**
 * Whether this tab may run the backend; with shared workers, every tab may.
 * The claim lasts as long as the tab, so a start after a failed one (Retry)
 * finds this tab holding it already.
 */
export const claimBackend = (): Promise<BackendClaim> => {
  if (!navigator.locks) return Promise.resolve('unsupported');
  if (sharedWorkersAvailable()) return Promise.resolve('mine');
  if (!claimed) {
    const claim = new Promise<BackendClaim>((resolve) => {
      navigator.locks.request('dirac-backend-owner', { ifAvailable: true }, (lock) => {
        resolve(lock ? 'mine' : 'taken');
        // Never settles while the tab lives, so the lock is held until then.
        return lock ? forever() : undefined;
      });
    });
    claimed = claim;
    // Refused: asked again next time, once the other tab may have closed.
    claim.then((held) => {
      if (held !== 'mine' && claimed === claim) claimed = undefined;
    });
  }
  return claimed;
};
