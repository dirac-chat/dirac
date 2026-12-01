import type { Transport } from './client';
import { AccountSummary, COMMANDS, Down, FileRef, KeyedOp, STREAMS, Up } from './protocol.gen';

/**
 * The transport of the web app. The backend runs in workers that every tab
 * shares: one hub for the account registry, and one worker per account,
 * named by the account's slot. This routes each message to the right one.
 */

const HUB = 'dirac-hub';
const ACCOUNT_PREFIX = 'dirac-account-';
const PENDING_PREFIX = 'pending:';
/** The subscription the transport itself keeps on the `accounts` stream. */
const ACCOUNTS_SUB = 0;

type Port = {
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

/** Messages of the transport itself, outside the protocol. */
type Control = { t: 'fatal'; error: string };

const isControl = (message: Down | Control): message is Control => message.t === 'fatal';

export type WebTransportOptions = {
  /** Called when a worker could not start its backend. */
  onFatal?: (worker: string, error: string) => void;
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

  private readonly ports = new Map<string, Port>();

  /** MXID to slot, as far as known. */
  private readonly slots = new Map<string, string>();

  private accountsKnown = false;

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

  /** Logins in flight, by request ID: their result names a new account. */
  private readonly logins = new Map<number, string>();

  private readonly tabLock = `dirac-tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;

  private nextFile = 1;

  /** Resolves when the tab holds its lock; never, where locks do not exist. */
  private readonly lockHeld: Promise<void>;

  private readonly options: WebTransportOptions;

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
    if (up.t === 'unsub') {
      const worker = this.subWorkers.get(up.id);
      if (!worker) return;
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

  async stage(account: string | undefined, file: Blob): Promise<FileRef> {
    const data = await file.arrayBuffer();
    const worker = this.workerOf(account);
    if (!worker) throw new Error(`no account ${account ?? ''}`);
    // Named after the tab, so that two tabs never give the same name.
    const id = `${this.tabLock}-${this.nextFile}`;
    this.nextFile += 1;
    // The bytes move to the worker instead of being copied. The message is
    // handled before any command sent after it.
    this.port(worker).postMessage({ t: 'file', id, data }, [data]);
    return { id };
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
    if (up.t === 'sub') this.subWorkers.set(up.id, worker);
    if (
      up.t === 'req' &&
      (up.method === 'auth.loginPassword' ||
        up.method === 'auth.loginToken' ||
        up.method === 'auth.register')
    ) {
      this.logins.set(up.id, worker.slice(ACCOUNT_PREFIX.length));
    }
    this.port(worker).postMessage(up);
  }

  private fail(up: Up, message: string) {
    const error = { code: 'not_found' as const, message };
    if (up.t === 'req') this.onMessage({ t: 'res', id: up.id, ok: false, error });
    else if (up.t === 'sub') this.onMessage({ t: 'end', sub: up.id, error });
  }

  private port(worker: string): Port {
    const existing = this.ports.get(worker);
    if (existing) return existing;

    const onMessage = (event: MessageEvent<Down | Control>) => this.receive(worker, event.data);
    let port: Port;
    if (sharedWorkersAvailable()) {
      // The name differs per worker, which Vite cannot analyze; the worker
      // script itself is still bundled.
      const shared = new SharedWorker(
        new URL('./worker.ts', import.meta.url),
        /* @vite-ignore */ { type: 'module', name: worker }
      );
      shared.port.onmessage = onMessage;
      port = shared.port;
    } else {
      // Without shared workers this tab runs the backend alone; the caller
      // makes sure no second tab does (see `claimBackend`).
      const dedicated = new Worker(
        new URL('./worker.ts', import.meta.url),
        /* @vite-ignore */ { type: 'module', name: worker }
      );
      dedicated.onmessage = onMessage;
      port = dedicated;
    }
    // Only once the tab holds its lock: a worker that asked for it earlier
    // would get it at once and take the tab for gone.
    this.lockHeld.then(() => port.postMessage({ t: 'attach', lock: this.tabLock }));
    this.ports.set(worker, port);
    return port;
  }

  private receive(worker: string, message: Down | Control) {
    if (isControl(message)) {
      this.options.onFatal?.(worker, message.error);
      return;
    }
    if (worker === HUB && (message.t === 'snap' || message.t === 'diff')) {
      if (message.sub === ACCOUNTS_SUB) {
        this.trackAccounts(message);
        return;
      }
    }
    if (message.t === 'res') {
      const slot = this.logins.get(message.id);
      if (slot !== undefined) {
        this.logins.delete(message.id);
        // The account's key is its MXID from here on; the hub learns of it
        // a moment later, and the UI may use it at once.
        const result = message.ok
          ? (message.result as { account?: string; signedIn?: boolean } | null)
          : undefined;
        // A registration may leave the slot a blank login.
        const account = result?.signedIn === false ? undefined : result?.account;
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
    const learn = (summary: AccountSummary) => {
      if (summary.userId) this.slots.set(summary.userId, summary.slot);
      // Every account syncs while any tab is open, whichever one a tab shows.
      if (summary.phase !== 'pending') this.port(ACCOUNT_PREFIX + summary.slot);
    };
    if (message.t === 'snap') {
      (message.data as AccountSummary[]).forEach(learn);
    } else {
      (message.ops as Array<KeyedOp<AccountSummary>>).forEach((op) => {
        if (op.op === 'upsert') learn(op.value);
        else this.slots.delete(op.key);
      });
    }
    if (!this.accountsKnown) {
      this.accountsKnown = true;
      const { waiting } = this;
      this.waiting = [];
      waiting.forEach((up) => this.send(up));
    }
  }
}

/**
 * For browsers without shared workers: resolves to true when this tab may
 * run the backend, false when another tab already does. The claim lasts as
 * long as the tab.
 */
export const claimBackend = (): Promise<boolean> =>
  new Promise((resolve) => {
    if (sharedWorkersAvailable() || !navigator.locks) {
      resolve(true);
      return;
    }
    navigator.locks.request('dirac-backend-owner', { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      // Never settles while the tab lives, so the lock is held until then.
      return lock ? forever() : undefined;
    });
  });
