/* eslint-disable max-classes-per-file */
import { BackendClient, BackendError, StreamName } from './client';
import { KeyedOp, ListOp, STREAMS, Streams } from './protocol.gen';
import { keepDeviceTrust, keepSessionTrust } from './keptTrust';
import { diagnostics, pseudonym } from '../app/utils/diagnostics';

/**
 * The UI's copy of the backend state it has on screen. The backend owns the
 * state; streams keep this copy current, components read it synchronously,
 * and nothing in the UI writes to it.
 */

/**
 * `loading` while a stream has delivered nothing yet, the only time a view
 * may show a loading state for it; `refreshing` while what it holds stays on
 * screen and is being replaced after a gap (current for display, not proof
 * for a decision); `ready`; `ended`.
 */
export type StreamStatus = 'loading' | 'refreshing' | 'ready' | 'ended';

type ShapeOf<S extends StreamName> = Streams[S]['shape'];
export type ValueStream = { [S in StreamName]: ShapeOf<S> extends 'value' ? S : never }[StreamName];
export type KeyedStream = { [S in StreamName]: ShapeOf<S> extends 'keyed' ? S : never }[StreamName];
export type ListStream = { [S in StreamName]: ShapeOf<S> extends 'list' ? S : never }[StreamName];
export type ItemOf<S extends StreamName> = Streams[S]['item'];

/** Runs a function soon: once per frame while the page is visible. */
export type Schedule = (run: () => void) => void;

/**
 * How long a frame asked for while the page was visible may take, in
 * milliseconds, before the function runs without it.
 */
const FRAME_PATIENCE = 100;

/**
 * Runs `run` with the next frame, or a little later without one. Hidden pages
 * get no animation frames, and neither does one that is hidden before the
 * frame it asked for came, until it is shown again; their replica still has
 * to follow, for calls, badges and notifications.
 */
export const withNextFrame: Schedule = (run) => {
  if (typeof requestAnimationFrame !== 'function' || document.visibilityState !== 'visible') {
    setTimeout(run, 0);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const frame = requestAnimationFrame(() => {
    clearTimeout(timer);
    run();
  });
  timer = setTimeout(() => {
    cancelAnimationFrame(frame);
    run();
  }, FRAME_PATIENCE);
};

/** A stable text form of stream parameters: equal parameters, equal text. */
export const stableKey = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableKey(v)}`).join(',')}}`;
};

const EMPTY: readonly never[] = Object.freeze([]);

/**
 * A snapshot as the replica applies it. Only a complete one may take away
 * what a store holds: a partial one adds and updates. A stream that opens
 * again (a reconnect, a lost message, a retry, a new worker) starts with a
 * snapshot, and what the store held stays on screen until that snapshot is
 * applied, in one step with nothing in between.
 */
export type Snapshot = { data: unknown; partial: boolean };

/** The value streams whose trust a new snapshot keeps while it is read again. */
const KEPT_WHILE_READ: Partial<Record<StreamName, (held: never, incoming: never) => unknown>> = {
  session: keepSessionTrust,
  devices: keepDeviceTrust,
};

/** Delays between attempts to reopen a stream the backend ended. */
const RETRY_DELAYS = [500, 1000, 2000, 5000, 10000, 30000];

/**
 * How long a stream in use waits for its first answer, each wait after the
 * last. After the first, the page only makes sure the backend's answers still
 * reach it: some streams answer late by design (an index another tab holds
 * says so after a while). After each later one the stream is closed and
 * opened again; after the last it is left as it is.
 */
export const SILENCE_WAITS = [15_000, 30_000, 60_000, 120_000];

/** After how many waits without an answer the page says so and asks again. */
export const SILENCE_SHOWN_AFTER = 2;

/** One open stream's state. Subclasses hold it in the stream's shape. */
export abstract class StreamStore {
  status: StreamStatus = 'loading';

  error: BackendError | undefined;

  /** How many components use the store. */
  refs = 0;

  close: (() => void) | undefined;

  lingering: ReturnType<typeof setTimeout> | undefined;

  retry: ReturnType<typeof setTimeout> | undefined;

  failures = 0;

  /** Since when the stream waits for its first answer (`Date.now()`). */
  waitingSince: number | undefined;

  /** How many waits for the first answer ran out. */
  silences = 0;

  silence: ReturnType<typeof setTimeout> | undefined;

  private readonly listeners = new Set<() => void>();

  private pending: Array<() => void> = [];

  readonly key: string;

  readonly stream: StreamName;

  readonly params: unknown;

  readonly account: string | undefined;

  /** The sign-in the stream is for; none follows the account's current one. */
  readonly signIn: string | undefined;

  constructor(
    key: string,
    stream: StreamName,
    params: unknown,
    account: string | undefined,
    signIn?: string
  ) {
    this.key = key;
    this.stream = stream;
    this.params = params;
    this.account = account;
    this.signIn = signIn;
  }

  /** For `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  markReady() {
    this.status = 'ready';
    this.error = undefined;
    this.failures = 0;
    this.heard();
  }

  /** The stream is opened: it waits for its first answer from now, if not already. */
  startWaiting() {
    if (this.waitingSince === undefined) this.waitingSince = Date.now();
  }

  /**
   * Runs `ranOut` once `SILENCE_WAITS`' next wait passed with no answer,
   * after counting it; nothing after the last wait.
   */
  awaitAnswer(ranOut: () => void) {
    if (this.silence !== undefined) clearTimeout(this.silence);
    this.silence = undefined;
    if (this.silences >= SILENCE_WAITS.length) return;
    this.silence = setTimeout(() => {
      this.silence = undefined;
      if (this.waitingSince === undefined || !this.close) return;
      this.silences += 1;
      ranOut();
    }, SILENCE_WAITS[this.silences]);
    // Never what keeps a process (a test's) running.
    (this.silence as { unref?: () => void }).unref?.();
  }

  /** The waits start over, as when the user asks again. */
  restartWaits() {
    this.silences = 0;
  }

  /** The stream answered, or stopped waiting for an answer. */
  heard() {
    this.waitingSince = undefined;
    this.silences = 0;
    if (this.silence !== undefined) clearTimeout(this.silence);
    this.silence = undefined;
  }

  /** What the store holds stays shown while a fresh snapshot replaces it. */
  markRefreshing() {
    if (this.status === 'loading') return;
    this.status = 'refreshing';
    this.error = undefined;
  }

  markEnded(error: BackendError) {
    this.status = 'ended';
    this.error = error;
  }

  setClose(close: (() => void) | undefined) {
    this.close = close;
  }

  /** Runs `reopen` after a delay that grows with every failure in a row. */
  retryAfter(reopen: () => void) {
    const delay = RETRY_DELAYS[Math.min(this.failures, RETRY_DELAYS.length - 1)];
    this.failures += 1;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      reopen();
    }, delay);
  }

  /** Stops everything the store has pending, when its last user left. */
  dispose() {
    if (this.lingering !== undefined) clearTimeout(this.lingering);
    this.lingering = undefined;
    this.close?.();
    this.close = undefined;
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    this.heard();
  }

  retain() {
    this.refs += 1;
    if (this.lingering !== undefined) {
      clearTimeout(this.lingering);
      this.lingering = undefined;
    }
  }

  /** Returns true when nothing uses the store any more. */
  release(): boolean {
    this.refs -= 1;
    return this.refs <= 0;
  }

  lingerFor(ms: number, done: () => void) {
    this.lingering = setTimeout(() => {
      this.lingering = undefined;
      done();
    }, ms);
  }

  /** Queues a change. Returns true when nothing was queued before. */
  enqueue(change: () => void): boolean {
    this.pending.push(change);
    return this.pending.length === 1;
  }

  /** Applies what was queued, then tells the components once. */
  flush() {
    const { pending } = this;
    if (pending.length === 0) return;
    this.pending = [];
    pending.forEach((change) => change());
    this.changed();
    this.listeners.forEach((listener) => listener());
  }

  /** Called after a batch of changes, before listeners run. */
  protected abstract changed(): void;

  abstract applySnapshot(snapshot: Snapshot): void;

  abstract applyOps(ops: unknown[]): void;
}

export class ValueStore<T> extends StreamStore {
  private value: T | undefined;

  /** Whether a snapshot was applied: `value` may itself be undefined. */
  private held = false;

  get = (): T | undefined => this.value;

  // eslint-disable-next-line class-methods-use-this
  protected changed() {
    // A value has nothing derived from it to refresh.
  }

  /**
   * What of the held value a new one keeps while the backend reads it again
   * (see `keptTrust`); none for most streams.
   */
  keep: ((held: T, incoming: T) => T) | undefined;

  /**
   * A value is replaced as a whole, so a partial one has nothing to add to
   * what is held: it is taken only while nothing is.
   */
  applySnapshot({ data, partial }: Snapshot) {
    if (partial && this.held) return;
    const incoming = data as T;
    this.value =
      this.keep && this.held && this.value !== undefined && incoming !== undefined
        ? this.keep(this.value, incoming)
        : incoming;
    this.held = true;
  }

  // eslint-disable-next-line class-methods-use-this
  applyOps() {
    throw new Error('a value stream sent a diff');
  }
}

export class KeyedStore<T> extends StreamStore {
  private readonly items = new Map<string, T>();

  private readonly keyListeners = new Map<string, Set<() => void>>();

  private touched = new Set<string>();

  private everything = false;

  private allCache: readonly T[] | undefined;

  private readonly keyField: string;

  constructor(
    key: string,
    stream: StreamName,
    params: unknown,
    account: string | undefined,
    keyField: string,
    signIn?: string
  ) {
    super(key, stream, params, account, signIn);
    this.keyField = keyField;
  }

  get = (key: string): T | undefined => this.items.get(key);

  has = (key: string): boolean => this.items.has(key);

  get size(): number {
    return this.items.size;
  }

  /** Every item, as an array that stays the same until something changes. */
  all = (): readonly T[] => {
    if (!this.allCache) this.allCache = Array.from(this.items.values());
    return this.allCache;
  };

  /** Listens to one key only, so a change elsewhere costs this listener nothing. */
  subscribeKey(key: string, listener: () => void): () => void {
    let listeners = this.keyListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.keyListeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners?.size === 0) this.keyListeners.delete(key);
    };
  }

  private keyOf(item: T): string {
    return (item as Record<string, unknown>)[this.keyField] as string;
  }

  protected changed() {
    this.allCache = undefined;
    if (this.everything) {
      this.keyListeners.forEach((listeners) => listeners.forEach((listener) => listener()));
    } else {
      this.touched.forEach((key) => this.keyListeners.get(key)?.forEach((listener) => listener()));
    }
    this.touched = new Set();
    this.everything = false;
  }

  /**
   * A complete snapshot is what the store holds from then on; a partial one
   * is applied as upserts, and nothing it leaves out is removed.
   */
  applySnapshot({ data, partial }: Snapshot) {
    if (partial) {
      (data as T[]).forEach((item) => {
        const key = this.keyOf(item);
        this.items.set(key, item);
        this.touched.add(key);
      });
      return;
    }
    this.items.clear();
    (data as T[]).forEach((item) => this.items.set(this.keyOf(item), item));
    this.everything = true;
  }

  applyOps(ops: unknown[]) {
    (ops as Array<KeyedOp<T>>).forEach((op) => {
      if (op.op === 'upsert') {
        const key = this.keyOf(op.value);
        this.items.set(key, op.value);
        this.touched.add(key);
      } else {
        this.items.delete(op.key);
        this.touched.add(op.key);
      }
    });
  }
}

/** Applies one list operation in place. */
export const applyListOp = <T>(list: T[], op: ListOp<T>): void => {
  switch (op.op) {
    case 'append':
      list.push(...op.values);
      break;
    case 'clear':
      list.splice(0);
      break;
    case 'pushFront':
      list.unshift(op.value);
      break;
    case 'pushBack':
      list.push(op.value);
      break;
    case 'popFront':
      list.shift();
      break;
    case 'popBack':
      list.pop();
      break;
    case 'insert':
      list.splice(op.index, 0, op.value);
      break;
    case 'set':
      list.splice(op.index, 1, op.value);
      break;
    case 'remove':
      list.splice(op.index, 1);
      break;
    case 'truncate':
      list.splice(op.length);
      break;
    case 'reset':
      list.splice(0, list.length, ...op.values);
      break;
    default:
  }
};

export class ListStore<T> extends StreamStore {
  private working: T[] = [];

  private snapshot: readonly T[] = EMPTY;

  /** The items, as an array that stays the same until something changes. */
  items = (): readonly T[] => this.snapshot;

  protected changed() {
    this.snapshot = this.working.slice();
  }

  /**
   * A list's diffs name positions in the backend's own list, so every list
   * snapshot is complete: no list stream sends a partial one.
   */
  applySnapshot({ data }: Snapshot) {
    this.working = (data as T[]).slice();
  }

  applyOps(ops: unknown[]) {
    (ops as Array<ListOp<T>>).forEach((op) => applyListOp(this.working, op));
  }
}

export type StoreFor<S extends StreamName> = S extends ValueStream
  ? ValueStore<ItemOf<S>>
  : S extends KeyedStream
  ? KeyedStore<ItemOf<S>>
  : ListStore<ItemOf<S>>;

export type ReplicaOptions = {
  schedule?: Schedule;
  /** How long a stream stays open after its last user left, in milliseconds. */
  linger?: number;
};

export class Replica {
  private readonly stores = new Map<string, StreamStore>();

  private readonly dirty = new Set<StreamStore>();

  private flushScheduled = false;

  /** Set once the backend is gone for good: no stream opens again. */
  private closed = false;

  private readonly schedule: Schedule;

  private readonly linger: number;

  readonly client: BackendClient;

  /** The streams in use that did not answer for a while (`silent`). */
  private silentNow: readonly StreamStore[] = [];

  private readonly silentListeners = new Set<() => void>();

  constructor(client: BackendClient, options: ReplicaOptions = {}) {
    this.client = client;
    this.schedule = options.schedule ?? withNextFrame;
    this.linger = options.linger ?? 3000;
  }

  /**
   * The store for a stream, created on first use. It carries nothing until
   * something retains it.
   */
  store<S extends StreamName>(
    stream: S,
    params: Streams[S]['params'],
    account: string | undefined,
    signIn: string | undefined
  ): StoreFor<S> {
    // One sign-in's stores are never another's, of the same user or not.
    const key = `${account ?? ''}\n${signIn ?? ''}\n${stream}\n${stableKey(params)}`;
    let store = this.stores.get(key);
    if (!store) {
      const meta = STREAMS[stream];
      if (meta.shape === 'value') {
        const value = new ValueStore(key, stream, params, account, signIn);
        value.keep = KEPT_WHILE_READ[stream] as typeof value.keep;
        store = value;
      } else if (meta.shape === 'keyed')
        store = new KeyedStore(key, stream, params, account, meta.key, signIn);
      else store = new ListStore(key, stream, params, account, signIn);
      this.stores.set(key, store);
    }
    return store as StoreFor<S>;
  }

  /** Opens the store's stream if it is not open, and keeps it open. */
  retain(store: StreamStore): void {
    store.retain();
    if (!store.close && store.retry === undefined) this.open(store);
  }

  /**
   * Lets the stream close once nothing has used it for a moment: `linger`
   * milliseconds, the replica's own wait unless given.
   */
  release(store: StreamStore, linger = this.linger): void {
    if (!store.release()) return;
    const close = () => {
      if (store.refs > 0) return;
      store.dispose();
      this.dirty.delete(store);
      // Not a newer store under the same key (see `forgetSignIn`).
      if (this.stores.get(store.key) === store) this.stores.delete(store.key);
      this.lookForSilence();
    };
    if (linger > 0) store.lingerFor(linger, close);
    else close();
  }

  /**
   * Closes every stream of the sign-in `signIn` of `account`, which ended,
   * and those of the account bound to no sign-in, and forgets what they
   * held: a new sign-in under the same account key starts from fresh
   * stores, never from the old session's.
   */
  forgetSignIn(account: string, signIn: string | undefined): void {
    this.stores.forEach((store, key) => {
      if (store.account !== account) return;
      if (store.signIn !== undefined && store.signIn !== signIn) return;
      store.dispose();
      this.dirty.delete(store);
      this.stores.delete(key);
    });
  }

  /**
   * Opens again the streams of `account` that are in use and not open: those
   * the backend ended for good (`cancelled`) when the account stopped, now
   * that it runs again, as after a clear of its cache. Their next snapshot
   * replaces what they held. With `signIn`, only streams of that sign-in, or
   * bound to none.
   */
  reopen(account: string, signIn?: string): void {
    if (this.closed) return;
    this.stores.forEach((store) => {
      if (
        store.account === account &&
        (signIn === undefined || store.signIn === undefined || store.signIn === signIn) &&
        !store.close &&
        store.retry === undefined &&
        (store.refs > 0 || store.lingering !== undefined)
      ) {
        this.open(store);
      }
    });
  }

  /**
   * Stops every stream for good, once the backend is gone: nothing is
   * opened or retried any more.
   */
  close(): void {
    this.closed = true;
    this.stores.forEach((store) => store.dispose());
    this.lookForSilence();
  }

  /**
   * The streams in use that have not answered at all for a while, after
   * being asked again: what is on screen waits for them.
   */
  silent = (): readonly StreamStore[] => this.silentNow;

  onSilent = (listener: () => void): (() => void) => {
    this.silentListeners.add(listener);
    return () => {
      this.silentListeners.delete(listener);
    };
  };

  /** Asks every silent stream again now, as the user's Try Again. */
  askAgain(): void {
    this.silentNow.forEach((store) => {
      store.restartWaits();
      this.reask(store);
    });
  }

  private lookForSilence() {
    const silent = Array.from(this.stores.values()).filter(
      (store) =>
        store.waitingSince !== undefined &&
        store.silences >= SILENCE_SHOWN_AFTER &&
        (store.refs > 0 || store.lingering !== undefined)
    );
    const same =
      silent.length === this.silentNow.length &&
      silent.every((store, index) => store === this.silentNow[index]);
    if (same) return;
    this.silentNow = silent;
    this.silentListeners.forEach((listener) => listener());
  }

  /** Waits for the stream's first answer; one that does not come is asked again. */
  private awaitAnswer(store: StreamStore) {
    store.awaitAnswer(() => {
      diagnostics.note('stream-silent', {
        stream: store.stream,
        account: store.account === undefined ? undefined : pseudonym(store.account),
        waitedMs: Date.now() - (store.waitingSince ?? Date.now()),
        silences: store.silences,
        inUse: store.refs > 0,
      });
      this.lookForSilence();
      this.client.check();
      const inUse = store.refs > 0 || store.lingering !== undefined;
      // Asking again waits anew; otherwise the next wait starts here.
      if (inUse && store.silences >= SILENCE_SHOWN_AFTER) this.reask(store);
      else this.awaitAnswer(store);
    });
  }

  /** Closes the stream and opens it again: the backend starts it anew. */
  private reask(store: StreamStore) {
    if (this.closed || !store.close) return;
    // Still waiting since it was first opened.
    store.close();
    store.setClose(undefined);
    this.open(store);
  }

  /** Applies every queued change now. For tests. */
  flush = (): void => {
    this.flushScheduled = false;
    const dirty = Array.from(this.dirty);
    this.dirty.clear();
    dirty.forEach((store) => store.flush());
  };

  private queue(store: StreamStore, change: () => void) {
    store.enqueue(change);
    this.dirty.add(store);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      this.schedule(this.flush);
    }
  }

  private open(store: StreamStore) {
    if (this.closed) return;
    store.startWaiting();
    const close = this.client.subscribe(
      store.stream,
      store.params as never,
      store.account,
      {
        // Applied with the store's other changes of the frame, so what it
        // held is replaced in one step, never emptied first.
        snapshot: (data, partial) => {
          // Heard at once, not at the next frame: a later wait would ask again.
          if (store.waitingSince !== undefined) {
            store.heard();
            this.lookForSilence();
          }
          this.queue(store, () => {
            store.applySnapshot({ data, partial });
            store.markReady();
          });
        },
        diff: (ops) => this.queue(store, () => store.applyOps(ops)),
        gap: () => {
          if (store.stream === 'session' || store.stream === 'devices') {
            this.queue(store, () => store.markRefreshing());
          }
        },
        end: (error) => {
          store.setClose(undefined);
          // An ended stream says so; its retries ask again.
          if (store.waitingSince !== undefined) {
            store.heard();
            this.lookForSilence();
          }
          this.queue(store, () => store.markEnded(error));
          // A request the backend rejects as malformed, or a logged-out
          // account, will not get better by asking again.
          if (error.code === 'bad_request' || error.code === 'cancelled') return;
          store.retryAfter(() => {
            if (store.refs > 0 || store.lingering !== undefined) this.open(store);
          });
        },
      },
      store.signIn
    );
    store.setClose(close);
    if (store.waitingSince !== undefined) this.awaitAnswer(store);
  }
}
