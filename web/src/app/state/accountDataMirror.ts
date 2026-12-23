/**
 * Where the account's copy of a mirrored setting lives: the backend's
 * `accountData` stream and `account.setData` (`backendAccountDataSource.ts`),
 * or anything else that can read, write and announce global account data.
 */
export type AccountDataSource = {
  /** The content of a global account data event; `undefined` while there is none. */
  get: (type: string) => unknown;
  /** Write a global account data event. Resolves once the homeserver has it. */
  set: (type: string, content: unknown) => Promise<void>;
  /**
   * The server-truth gate: whether what `get` returns reflects the homeserver
   * in this run, rather than what was stored on the device before it.
   */
  ready: () => boolean;
  /**
   * Called with an event type when that account data event changed, and
   * without one when something else changed that may have opened the gate.
   */
  subscribe: (listener: (type?: string) => void) => () => void;
};

/**
 * `off` — the per-device switch is off. Local applies, remote is ignored,
 * nothing is pushed.
 *
 * `pending-join` — the switch is on but this device has never reconciled with
 * the account and the two sides disagree, so the user has to choose which one
 * wins. Behaves exactly like `off` until they do: nothing is adopted, nothing
 * is pushed, nothing is lost by waiting.
 *
 * `synced` — this device follows the account.
 */
export type MirrorStatus = 'off' | 'pending-join' | 'synced';

export type MirrorCounts = {
  local: number;
  remote: number;
};

export type MirrorLocalStore<TLocal> = {
  read: () => TLocal;
  /**
   * Replace the whole synced picture in one atomic write (the feature's
   * `SET_SYNCED` action), so an adoption never publishes an intermediate
   * state back to the account.
   */
  write: (local: TLocal) => void;
  /**
   * `lost` says that nobody chose the new picture: another tab left the
   * storage without one, or with one that cannot be read.
   */
  subscribe: (listener: (lost?: boolean) => void) => () => void;
};

export type AccountDataMirrorConfig<TLocal> = {
  /**
   * Feature key. Names the joined marker (`<feature>SyncJoined<userId>`) and
   * the feature's entry in the startup join prompt queue.
   */
  feature: string;
  userId: string;
  /** Account data event types that can change the remote picture. */
  remoteEventTypes: string[];
  local: MirrorLocalStore<TLocal>;
  /** The "nothing is customized" picture, written by `leave('none')`. */
  empty: TLocal;
  /**
   * Compose the remote picture out of every source it lives in, sanitized.
   * `undefined` means the account has never been seeded — not "seeded but
   * empty", which is a picture like any other and must not be clobbered.
   *
   * `joined` is the mirror's own marker, passed down because for some features
   * the two cases are only distinguishable before the first reconcile: a
   * feature whose sources can all disappear again (room notifications, where a
   * mute-only account carries no event of its own) reads "neither source" as
   * never-seeded while joining and as seeded-but-empty afterward. Features
   * with a single source ignore it.
   */
  readRemote: (source: AccountDataSource, joined: boolean) => TLocal | undefined;
  /** Write the difference between `local` and `remote` up to the account. */
  pushRemote: (
    source: AccountDataSource,
    local: TLocal,
    remote: TLocal | undefined
  ) => Promise<void>;
  equals: (a: TLocal, b: TLocal) => boolean;
  isEmpty: (local: TLocal) => boolean;
  /** Item count for the prompts' copy. */
  count: (local: TLocal) => number;
  /** Write the per-device sync switch. Always the LAST step of join/leave. */
  setSyncEnabled: (enabled: boolean) => void;
};

/**
 * What the settings tile and the startup prompt drive the mirror through.
 * Kept free of the local picture's type so one tile and one prompt can serve
 * every feature.
 */
export type SyncController = {
  status: MirrorStatus;
  /**
   * Whether the server-truth gate has opened. Everything that reads the remote
   * picture — `counts`, `needsJoinPrompt`, `join` — can only be trusted once it
   * has: before that the device may still be serving what it stored, which can
   * lag the previous session's writes. The UI keeps the switch inert until
   * this is true.
   */
  ready: boolean;
  counts: () => MirrorCounts;
  /**
   * Whether turning sync on has something to lose, i.e. whether the "on"
   * prompt is worth showing. False when remote was never seeded, local is
   * empty, or the two already agree — then `join('remote')` runs straight
   * away.
   */
  needsJoinPrompt: () => boolean;
  join: (keep: 'remote' | 'local') => Promise<void>;
  leave: (keep: 'current' | 'none') => void;
};

export const syncJoinedKey = (feature: string, userId: string): string =>
  `${feature}SyncJoined${userId}`;

/**
 * How long a lost picture waits to be taken from the account again. An account
 * that another tab removes from the device loses its keys one by one, the
 * joined marker last, and nothing may be written for it after that.
 */
const LOST_SETTLE_MS = 1000;

type AccountDataMirrorOptions = {
  syncEnabled: boolean;
  onStatusChange?: (status: MirrorStatus) => void;
  onReadyChange?: () => void;
};

/**
 * The device-side half of an account-data-backed setting: adopt what the
 * account says, push what this device changes, and do neither while the user
 * has opted out or has not yet said which side wins.
 *
 * Deliberately React-free — it listens to an `AccountDataSource` and talks to
 * the local store through `config.local` — so the startup decision table below
 * can be exercised against a fake source. `state/hooks/accountDataMirror.tsx`
 * wraps it for components.
 *
 * Rules carried over from the hidden-media sync this was lifted from, each of
 * them learned the hard way:
 *
 * - **Server-truth gate.** No reconcile until the source says its account data
 *   comes from the homeserver in this run (`AccountDataSource.ready`). What the
 *   device stored can lag the previous session's writes (our own included),
 *   and adopting that stale snapshot deletes fresh local state for the few
 *   seconds until the sync catches up.
 * - **Dirty flag.** A local write before the gate opens marks local dirty; the
 *   at-ready reconcile then pushes instead of adopting.
 * - **Echo suppression** by whole-picture equality on both sides: adopting
 *   leaves local equal to remote so the push that follows the local write is
 *   skipped, and our own push echoes back an event whose adoption is a no-op.
 * - **Lost storage** is no choice of the user's and is never pushed. A picture
 *   lost on its own is taken from the account again; once the joined marker is
 *   gone too, as after clearing the site's data, nothing moves either way until
 *   the next reconcile.
 * - **Offline push failure** leaves local applied and retries on the next
 *   local change, or on the next start with no remote event.
 *
 * What is new: the core never merges on its own. Every transition into sync
 * goes through `join()`, called by a prompt or short-circuited when there is
 * nothing to lose.
 */
export class AccountDataMirror<TLocal> {
  private readonly source: AccountDataSource;

  private readonly config: AccountDataMirrorConfig<TLocal>;

  private readonly onStatusChange?: (status: MirrorStatus) => void;

  private readonly onReadyChange?: () => void;

  private syncEnabled: boolean;

  private serverTruthReady: boolean;

  private localDirty = false;

  /** Whether the marker was there in this run: gone since, the storage was cleared. */
  private wasJoined: boolean;

  /** Whether the local picture is lost and waits for the account's. */
  private localLost = false;

  private lostTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * The local picture as it stood before the server-truth gate opened, kept
   * only while the gate is shut. The startup table's "has this device been
   * syncing all along?" test runs against this rather than against the live
   * picture, so a write that races the pre-gate window cannot turn an
   * already-synced device into a prompt (see `reconcile`).
   */
  private preGateBaseline?: TLocal;

  private currentStatus: MirrorStatus;

  private unsubscribeLocal: (() => void) | null = null;

  private readonly unsubscribeSource: () => void;

  constructor(
    source: AccountDataSource,
    config: AccountDataMirrorConfig<TLocal>,
    options: AccountDataMirrorOptions
  ) {
    this.source = source;
    this.config = config;
    this.onStatusChange = options.onStatusChange;
    this.onReadyChange = options.onReadyChange;
    this.syncEnabled = options.syncEnabled;
    this.serverTruthReady = source.ready();
    this.wasJoined = this.isJoined();
    // The UI is live on what the device stored before the first sync, so the
    // user can be hiding things before this gate opens. Remember what they
    // started from.
    if (!this.serverTruthReady) this.preGateBaseline = config.local.read();
    // Optimistic: with the switch on, the device is assumed to be a device
    // that has been syncing all along until the reconcile says otherwise. The
    // alternative (starting at `pending-join`) would flash the startup prompt
    // on every launch before the gate opens.
    this.currentStatus = this.syncEnabled ? 'synced' : 'off';

    this.unsubscribeSource = source.subscribe(this.handleSource);
    if (this.syncEnabled) this.startLocalSubscription();
    if (this.syncEnabled && this.serverTruthReady) this.reconcile();
  }

  get status(): MirrorStatus {
    return this.currentStatus;
  }

  get ready(): boolean {
    return this.serverTruthReady;
  }

  dispose(): void {
    this.unsubscribeSource();
    this.stopLocalSubscription();
    this.settleLost();
  }

  /**
   * Follow the per-device switch. The switch's ONLY writers are `join()` and
   * `leave()`, both of which set it themselves and call this with a value it
   * already holds — so for them this must stay a no-op. Were anything else to
   * flip the switch on, the reconcile below would be reached without a marker
   * and, on a device whose local picture differs, would land on `pending-join`
   * rather than silently joining; it must never adopt or push behind the
   * user's back.
   */
  setSyncEnabled(enabled: boolean): void {
    if (this.syncEnabled === enabled) return;
    this.syncEnabled = enabled;

    if (!enabled) {
      this.stopLocalSubscription();
      this.setStatus('off');
      return;
    }

    this.startLocalSubscription();
    if (this.serverTruthReady) this.reconcile();
    else this.setStatus('synced');
  }

  counts(): MirrorCounts {
    const remote = this.config.readRemote(this.source, this.isJoined());
    return {
      local: this.config.count(this.config.local.read()),
      remote: remote === undefined ? 0 : this.config.count(remote),
    };
  }

  /** Only meaningful once `ready`; before that the remote picture may be stale. */
  needsJoinPrompt(): boolean {
    const remote = this.config.readRemote(this.source, this.isJoined());
    if (remote === undefined) return false;
    const local = this.config.local.read();
    return !this.config.isEmpty(local) && !this.config.equals(local, remote);
  }

  /**
   * Join sync. `'remote'` adopts the account's picture; `'local'` rewrites the
   * account from this device's picture and therefore needs the network — it
   * rejects on failure, leaving both the marker and the switch untouched so
   * the prompt can show the error and stay open.
   */
  async join(keep: 'remote' | 'local'): Promise<void> {
    const remote = this.config.readRemote(this.source, this.isJoined());

    if (keep === 'local') {
      await this.config.pushRemote(this.source, this.config.local.read(), remote);
      // The push has not necessarily echoed back into the client's account
      // data yet, so the reconcile below must not adopt what it reads there.
      // Dirty makes it push again instead; that second push is skipped the
      // moment the echo lands.
      this.localDirty = true;
    } else if (remote !== undefined) {
      this.config.local.write(remote);
    } else {
      // Nothing to adopt: the account has never been seeded, so this device's
      // picture seeds it. Dirty makes the reconcile below push rather than
      // adopt — which matters for a reader that, once joined, reports
      // "neither source" as an empty picture instead of as never-seeded.
      this.localDirty = true;
    }

    this.setJoined();
    this.syncEnabled = true;
    this.startLocalSubscription();
    // The switch flip is the last step so no effect of ours ever observes an
    // enabled state before the data is in the shape the user chose.
    this.config.setSyncEnabled(true);
    if (this.serverTruthReady) this.reconcile();
    else this.setStatus('synced');
  }

  /**
   * Leave sync. The account is never touched: it keeps whatever it had and the
   * other devices carry on syncing with each other.
   */
  leave(keep: 'current' | 'none'): void {
    // Stop reacting before touching local, or the clearing write below would
    // look like a local edit and be pushed up.
    this.syncEnabled = false;
    this.stopLocalSubscription();
    this.localDirty = false;
    this.settleLost();
    if (keep === 'none') this.config.local.write(this.config.empty);
    this.setStatus('off');
    this.config.setSyncEnabled(false);
  }

  private handleSource = (type?: string) => {
    if (!this.serverTruthReady && this.source.ready()) {
      this.serverTruthReady = true;
      if (this.syncEnabled) this.reconcile();
      // Only the reconcile that the gate opens is entitled to the baseline.
      this.preGateBaseline = undefined;
      this.onReadyChange?.();
      // The reconcile has just judged this very change. Handling it again as
      // a remote update would adopt what it decided to overwrite (a pre-gate
      // local write that it pushed).
      return;
    }
    if (type !== undefined) this.handleAccountData(type);
  };

  private handleAccountData = (type: string) => {
    if (!this.serverTruthReady) return;
    if (!this.config.remoteEventTypes.includes(type)) return;
    if (!this.syncEnabled || this.currentStatus !== 'synced') return;
    // Before the marker exists the startup table has not decided who wins yet,
    // so an early event must not be allowed to overwrite local behind its back.
    if (!this.isJoined()) return;
    const remote = this.config.readRemote(this.source, this.isJoined());
    if (remote === undefined) return;
    this.adopt(remote);
  };

  private handleLocalChange = (lost = false) => {
    if (!this.syncEnabled) return;
    if (this.wasJoined && !this.isJoined()) return;
    if (lost) {
      this.localDirty = false;
      this.localLost = true;
      this.lostTimer ??= setTimeout(this.recoverLost, LOST_SETTLE_MS);
      return;
    }
    // Not even with a change the user makes to it: the rest is missing.
    if (this.localLost) return;
    if (!this.serverTruthReady) {
      this.localDirty = true;
      // A device that has not joined yet holds the write back instead: the
      // startup table (and possibly the join prompt) still has to decide which
      // side wins, and pushing here would answer that question for the user.
      if (!this.isJoined()) return;
    } else if (this.currentStatus !== 'synced') return;
    this.push();
  };

  private recoverLost = () => {
    this.lostTimer = undefined;
    // The reconcile at the gate adopts what the account has.
    if (!this.serverTruthReady || !this.syncEnabled || !this.isJoined()) return;
    this.settleLost();
    const remote = this.config.readRemote(this.source, true);
    if (remote !== undefined) this.adopt(remote);
  };

  private settleLost(): void {
    clearTimeout(this.lostTimer);
    this.lostTimer = undefined;
    this.localLost = false;
  }

  private startLocalSubscription(): void {
    if (this.unsubscribeLocal) return;
    this.unsubscribeLocal = this.config.local.subscribe(this.handleLocalChange);
  }

  private stopLocalSubscription(): void {
    this.unsubscribeLocal?.();
    this.unsubscribeLocal = null;
  }

  private setStatus(status: MirrorStatus): void {
    if (this.currentStatus === status) return;
    this.currentStatus = status;
    this.onStatusChange?.(status);
  }

  private isJoined(): boolean {
    return localStorage.getItem(syncJoinedKey(this.config.feature, this.config.userId)) !== null;
  }

  private setJoined(): void {
    localStorage.setItem(syncJoinedKey(this.config.feature, this.config.userId), 'true');
    this.wasJoined = true;
  }

  private adopt(remote: TLocal): void {
    if (this.config.equals(this.config.local.read(), remote)) return;
    this.config.local.write(remote);
  }

  private push(): void {
    const local = this.config.local.read();
    const remote = this.config.readRemote(this.source, this.isJoined());
    if (remote !== undefined && this.config.equals(local, remote)) return;
    this.config.pushRemote(this.source, local, remote).catch(() => {
      // Offline/transient failure: the picture stays locally applied; the next
      // local change (or the next session start with no remote event) retries.
    });
  }

  /**
   * The startup decision table, run once server truth is confirmed and again
   * whenever sync is (re-)enabled after that:
   *
   * | Remote  | Joined marker | Local                     | Action                    |
   * |---------|---------------|---------------------------|---------------------------|
   * | absent  | any           | empty                     | nothing; set marker       |
   * | absent  | any           | non-empty                 | push (seeds); set marker  |
   * | present | set           | any                       | adopt (dirty → push)      |
   * | present | unset         | empty, or equal to remote | adopt; set marker         |
   * | present | unset         | non-empty and differs     | `pending-join`            |
   *
   * The "equal → set marker" row is what introduces the marker retroactively:
   * a device that has been syncing all along has local equal to remote and is
   * marked silently, so nobody who never opted out is ever prompted. That row
   * is judged on `preGateBaseline` — what local looked like before the gate
   * opened — because the UI is live during the pre-gate window: a hide made in
   * those first seconds would otherwise make local differ from remote and
   * raise a prompt whose default answer would then discard it. With the
   * baseline the write is treated as it always was, as a raced local write
   * that wins: dirty → push.
   */
  private reconcile(): void {
    if (!this.serverTruthReady || !this.syncEnabled) return;
    this.settleLost();

    const remote = this.config.readRemote(this.source, this.isJoined());
    const local = this.config.local.read();

    if (remote === undefined) {
      if (!this.config.isEmpty(local)) this.push();
      this.localDirty = false;
      this.setJoined();
      this.setStatus('synced');
      return;
    }

    if (this.isJoined()) {
      if (this.localDirty) {
        this.localDirty = false;
        this.push();
      } else {
        this.adopt(remote);
      }
      this.setStatus('synced');
      return;
    }

    const baseline = this.preGateBaseline ?? local;
    if (this.config.isEmpty(baseline) || this.config.equals(baseline, remote)) {
      // Dirty → push also covers a brand-new device whose only local entries
      // were made in the pre-gate window: they replace the account's picture
      // rather than being discarded. Deliberate — same "raced local write
      // wins" rule as the marker-set row, and the shipped behavior.
      if (this.localDirty) this.push();
      else this.adopt(remote);
      this.localDirty = false;
      this.setJoined();
      this.setStatus('synced');
      return;
    }

    // A pre-gate write on a drifted device is part of the local picture the
    // join prompt will offer; it is not a pending push, so drop the flag
    // rather than let it steer the reconcile that follows `join()`.
    this.localDirty = false;
    this.setStatus('pending-join');
  }
}
