/* eslint-disable max-classes-per-file */
import { BackendClient, BackendError, StreamName } from './client';
import { KeyedOp, ListOp, STREAMS, Streams } from './protocol.gen';
import { keepAccounts } from './keptAccounts';
import { keepCount } from './keptCount';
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

/** How long a store shown from an earlier run waits for a first user. */
const SHOWN_FOR_MS = 60_000;

/** Delays between attempts to reopen a stream the backend ended. */
const RETRY_DELAYS = [500, 1000, 2000, 5000, 10000, 30000];

/**
 * How long a stream waits for the first snapshot of its subscription, each
 * wait after the last, across the errors and retries in between. After the
 * first, the page only makes sure the backend's answers still reach it.
 * After each later one a stream that is open is closed and opened again;
 * after the last it is left as it is.
 */
export const SILENCE_WAITS = [15_000, 30_000, 60_000, 120_000];

/** After how many waits without a snapshot the page says so and asks again. */
export const SILENCE_SHOWN_AFTER = 2;

/**
 * Streams whose first answer may take long by design, which nothing waits
 * for and no screen holds back on: an account's data after this run's first
 * sync (offline, as long as it lasts), recent emoji on a cold start, the
 * search index's state, presence in a room whose members are not yet known,
 * shared rooms, a user's verification. Asking them again only starts their
 * work over.
 */
const answersLate = (stream: StreamName, params: unknown): boolean => {
  const p = params as { afterSync?: boolean; roomId?: string } | undefined;
  switch (stream) {
    case 'recentEmoji':
    case 'searchIndex':
    case 'userRooms':
    case 'userVerification':
      return true;
    case 'accountData':
      return p?.afterSync === true;
    case 'presence':
      return p?.roomId !== undefined;
    default:
      return false;
  }
};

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

  /**
   * Since when the stream waits for the first snapshot of a subscription
   * (`Date.now()`): of the one it opened, or the one it opened again after
   * a gap. Only a snapshot ends the wait; errors and retries in between do
   * not.
   */
  waitingSince: number | undefined;

  /** How many waits ran out since the waits (re)started (`SILENCE_WAITS`). */
  silences = 0;

  /**
   * Waited long enough to be said not to have loaded, until a snapshot
   * comes: asking again does not take that back.
   */
  overdue = false;

  /** A snapshot came, applied or about to be. */
  heardFirst = false;

  /** How many times it ended while waiting, and the last error. */
  ends = 0;

  lastError: BackendError | undefined;

  /**
   * Opened once more after the backend ended it `cancelled`, as when its
   * account starts again: only a snapshot allows another time.
   */
  cancelRetried = false;

  silence: ReturnType<typeof setTimeout> | undefined;

  /** Never watched: its first answer takes long by design (`answersLate`). */
  readonly late: boolean;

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
    this.late = answersLate(stream, params);
  }

  /** For `useSyncExternalStore`. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Applied with the snapshot that made it ready. The wait for it ended
   * when it arrived (`heard`), never here: by now a newer subscription may
   * wait for its own.
   */
  markReady() {
    this.status = 'ready';
    this.error = undefined;
    this.failures = 0;
  }

  /** A subscription is opened: it waits for its first snapshot from now, if not already. */
  startWaiting() {
    if (this.waitingSince === undefined) this.waitingSince = Date.now();
  }

  /**
   * Runs `ranOut` once `SILENCE_WAITS`' next wait passed with no snapshot,
   * after counting it; nothing after the last wait. A wait already running
   * goes on: reopening does not start it over.
   */
  awaitAnswer(ranOut: () => void) {
    if (this.silence !== undefined || this.waitingSince === undefined) return;
    if (this.silences >= SILENCE_WAITS.length) return;
    this.silence = setTimeout(() => {
      this.silence = undefined;
      if (this.waitingSince === undefined) return;
      this.silences += 1;
      if (this.silences >= SILENCE_SHOWN_AFTER) this.overdue = true;
      ranOut();
    }, SILENCE_WAITS[this.silences]);
    // Never what keeps a process (a test's) running.
    (this.silence as { unref?: () => void }).unref?.();
  }

  /** The waits start over, as when the user asks again; still overdue until a snapshot. */
  restartWaits() {
    this.silences = 0;
    if (this.silence !== undefined) clearTimeout(this.silence);
    this.silence = undefined;
  }

  /** Ended while it may still wait: counted for Copy Diagnostics. */
  endedWaiting(error: BackendError) {
    if (this.waitingSince === undefined) return;
    this.ends += 1;
    this.lastError = error;
  }

  /** A snapshot came, or nothing waits for one any more. */
  heard() {
    this.waitingSince = undefined;
    this.silences = 0;
    this.overdue = false;
    this.ends = 0;
    this.lastError = undefined;
    this.cancelRetried = false;
    if (this.silence !== undefined) clearTimeout(this.silence);
    this.silence = undefined;
  }

  /** Ends the wait for the retry it holds, to open now. */
  retryNow(): boolean {
    if (this.retry === undefined) return false;
    clearTimeout(this.retry);
    this.retry = undefined;
    return true;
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

  /**
   * What an item held keeps of itself when a new one comes; none for most
   * streams. `opening`: the new one is of a snapshot, not a change.
   */
  keep: ((held: T | undefined, incoming: T, opening: boolean) => T) | undefined;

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

  private take(item: T, held: T | undefined, opening: boolean) {
    this.items.set(this.keyOf(item), this.keep ? this.keep(held, item, opening) : item);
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
        this.take(item, this.items.get(key), true);
        this.touched.add(key);
      });
      return;
    }
    const before = this.keep && new Map(this.items);
    this.items.clear();
    (data as T[]).forEach((item) => this.take(item, before?.get(this.keyOf(item)), true));
    this.everything = true;
  }

  applyOps(ops: unknown[]) {
    (ops as Array<KeyedOp<T>>).forEach((op) => {
      if (op.op === 'upsert') {
        const key = this.keyOf(op.value);
        this.take(op.value, this.items.get(key), false);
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
      } else if (meta.shape === 'keyed') {
        const keyed = new KeyedStore(key, stream, params, account, meta.key, signIn);
        if (stream === 'accounts') {
          keyed.keep = keepAccounts((slot) => this.client.startsAnew(slot)) as typeof keyed.keep;
        } else if (stream === 'rooms') keyed.keep = keepCount as typeof keyed.keep;
        store = keyed;
      } else store = new ListStore(key, stream, params, account, signIn);
      this.stores.set(key, store);
    }
    return store as StoreFor<S>;
  }

  /**
   * Has a store nothing came for yet show `data`, as it was at an earlier run
   * (`keptStart.ts`): a snapshot that proves nothing (`refreshing`), until the
   * stream's own takes its place. One that nothing uses for `SHOWN_FOR_MS` is
   * let go. False if the store holds something already.
   */
  show<S extends StreamName>(
    stream: S,
    params: Streams[S]['params'],
    account: string | undefined,
    signIn: string | undefined,
    data: Streams[S]['snapshot']
  ): boolean {
    const store: StreamStore = this.store(stream, params, account, signIn);
    if (this.closed || store.status !== 'loading' || store.heardFirst) return false;
    store.enqueue(() => {
      store.applySnapshot({ data, partial: true });
      store.status = 'refreshing';
    });
    store.flush();
    if (store.refs === 0) this.letGoLater(store, SHOWN_FOR_MS);
    return true;
  }

  /** Opens the store's stream if it is not open, and keeps it open. */
  retain(store: StreamStore): void {
    store.retain();
    if (!store.close && store.retry === undefined) this.open(store);
    // In use again: a store still waiting is said to again.
    if (store.overdue && store.refs === 1) this.lookForSilence();
  }

  /**
   * Lets the stream close once nothing has used it for a moment: `linger`
   * milliseconds, the replica's own wait unless given.
   */
  release(store: StreamStore, linger = this.linger): void {
    if (!store.release()) return;
    // Nothing on screen waits for it any more, lingering or not.
    if (store.overdue) this.lookForSilence();
    this.letGoLater(store, linger);
  }

  private letGoLater(store: StreamStore, linger: number): void {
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
    this.lookForSilence();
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
   * The streams in use that got no snapshot for a while, though asked
   * again or retried: what is on screen waits for them. A view says so
   * only for its own (`account`).
   */
  silent = (): readonly StreamStore[] => this.silentNow;

  onSilent = (listener: () => void): (() => void) => {
    this.silentListeners.add(listener);
    return () => {
      this.silentListeners.delete(listener);
    };
  };

  /**
   * Asks every silent stream again now, as the user's Try Again: one open
   * is closed and opened again, one waiting to be retried or ended for good
   * is opened. They stay silent until a snapshot comes.
   */
  askAgain(): void {
    if (this.closed) return;
    this.client.hurry();
    this.silentNow.forEach((store) => {
      store.restartWaits();
      if (store.close) this.reask(store);
      else {
        store.retryNow();
        this.open(store);
      }
    });
  }

  private lookForSilence() {
    const silent = Array.from(this.stores.values()).filter(
      (store) => store.overdue && store.waitingSince !== undefined && store.refs > 0
    );
    const same =
      silent.length === this.silentNow.length &&
      silent.every((store, index) => store === this.silentNow[index]);
    if (same) return;
    this.silentNow = silent;
    this.silentListeners.forEach((listener) => listener());
  }

  /**
   * Waits for the snapshot of the store's subscription; one that does not
   * come is asked again while the stream is open. One that keeps ending
   * waits on, its retries asking again.
   */
  private awaitAnswer(store: StreamStore) {
    if (store.late) return;
    store.awaitAnswer(() => {
      diagnostics.note('stream-silent', {
        stream: store.stream,
        account: store.account === undefined ? undefined : pseudonym(store.account),
        waitedMs: Date.now() - (store.waitingSince ?? Date.now()),
        silences: store.silences,
        inUse: store.refs > 0,
        ...(store.ends > 0 ? { ended: store.ends, error: store.lastError?.code } : {}),
      });
      this.lookForSilence();
      this.client.check();
      // Asking again keeps waiting; the next wait starts here.
      if (store.close && store.refs > 0 && store.silences >= SILENCE_SHOWN_AFTER) {
        this.reask(store);
      }
      this.awaitAnswer(store);
    });
  }

  /** Closes the stream and opens it again: the backend starts it anew. */
  private reask(store: StreamStore) {
    if (this.closed || !store.close) return;
    store.close();
    store.setClose(undefined);
    this.open(store);
  }

  /** Whether a stream the backend ended may be opened again. */
  private mayRetry(store: StreamStore, error: BackendError): boolean {
    // A request the backend rejects as malformed will not get better.
    if (error.code === 'bad_request') return false;
    // Nor does a message appear that the homeserver says is not there. Once it
    // was shown, what is around it goes on being followed.
    if (
      store.stream === 'timeline' &&
      (store.params as Streams['timeline']['params']).focus.t === 'event' &&
      !store.heardFirst &&
      ['M_NOT_FOUND', 'M_FORBIDDEN'].includes(error.errcode ?? '')
    ) {
      return false;
    }
    if (error.code !== 'cancelled') return true;
    // Its sign-in is over, or about to start again (a clear of the cache
    // restarts the account under the same sign-in): opened once more, it
    // waits for that sign-in to run again, or is refused for good. Never
    // again before a snapshot, never for a stream bound to no sign-in, nor
    // once nothing reaches the backend any more.
    if (store.signIn === undefined || store.cancelRetried || this.client.isFrozen()) return false;
    // eslint-disable-next-line no-param-reassign
    store.cancelRetried = true;
    return true;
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
    // Each subscription waits for its own snapshot.
    store.startWaiting();
    const close = this.client.subscribe(
      store.stream,
      store.params as never,
      store.account,
      {
        // Applied with the store's other changes of the frame, so what it
        // held is replaced in one step, never emptied first.
        snapshot: (data, partial) => {
          // eslint-disable-next-line no-param-reassign
          store.heardFirst = true;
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
          // The client opens it again (a lost message, a new connection):
          // the new subscription waits for its snapshot as any other.
          store.startWaiting();
          this.awaitAnswer(store);
          if (store.stream === 'session' || store.stream === 'devices') {
            this.queue(store, () => store.markRefreshing());
          }
        },
        end: (error) => {
          store.setClose(undefined);
          // Still waiting for a snapshot: the time counts on across retries.
          store.endedWaiting(error);
          this.queue(store, () => store.markEnded(error));
          if (!this.mayRetry(store, error)) return;
          store.retryAfter(() => {
            if (store.refs > 0 || store.lingering !== undefined) this.open(store);
          });
        },
      },
      store.signIn
    );
    store.setClose(close);
    this.awaitAnswer(store);
  }
}
