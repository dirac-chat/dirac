import { backendRuns } from '../host/ways';
import { BackendClient } from '../../backend/client';
import {
  AccountSummary,
  Capability,
  PROTOCOL_VERSION,
  SessionLeft as SessionLeftNote,
} from '../../backend/protocol.gen';
import { KeyedStore, Replica } from '../../backend/replica';
import { KeptStart, readKeptStart, showKeptStart } from '../../backend/keptStart';
import { WebTransport, claimBackend } from '../../backend/webTransport';
import { TauriTransport } from '../../backend/tauriTransport';
import { ServerTransport } from '../../backend/serverTransport';
import { StoreProblem, pageStorageStartProblem, storeProblem } from '../../backend/storeEncryption';
import { pageStorageProblem } from '../../backend/pageStorage';
import { SERVER_BASE } from '../../backend/serverHost';
import { setServerConnection } from './serverConnection';
import type { Transport } from '../../backend/client';
import { announceSessionLeft } from '../utils/sessionLeft';
import { queryClient } from './queryClient';
import { dropSearchesOfLoginsGone } from '../features/message-search/searchKeys';
import { importEmojiUsageOfAccounts } from '../plugins/emoji-usage-import';
import { onSignInsChanged, watchSignIns } from './signIns';
import { dropAccountQueries } from './accountQueries';
import { noteBackendGone, noteWebReloadRequired } from './webUpdate';
import { watchSyncDiagnostics } from '../utils/diagnostics';
import { tellInView } from './inView';

/**
 * `otherTab`: this browser cannot share the backend between tabs, and
 * another tab already runs it. `updated`: a newer version of the app took
 * over, in another tab, or the backend speaks another version of the
 * protocol; reloading brings this tab up to date. `blocked`: an older
 * version of the app, open in another tab, keeps the backend.
 * `unsupported`: this browser has neither shared workers nor Web Locks, so
 * nothing keeps a second tab from running the same accounts. `pageStorage`:
 * the desktop app could not load what the page keeps (`pageStorage.ts`).
 */
export type BackendStartReason =
  | 'otherTab'
  | 'failed'
  | 'updated'
  | 'blocked'
  | 'storage'
  | 'unsupported'
  | 'pageStorage'
  | StoreProblem;

/**
 * Why the start waits: an older version of the app, open in another tab,
 * keeps the backend (`olderVersion`), or keeps it until a call there ends
 * (`callElsewhere`) or a message or file there is sent (`sendingElsewhere`).
 * The start goes on once it lets go.
 */
export type StartWait = 'olderVersion' | 'callElsewhere' | 'sendingElsewhere';

let startWait: StartWait | undefined;
const startWaitListeners = new Set<(wait: StartWait | undefined) => void>();
const setStartWait = (wait: StartWait | undefined) => {
  if (startWait === wait) return;
  startWait = wait;
  startWaitListeners.forEach((listener) => listener(wait));
};

/** Hears why the start waits, at once and on every change. */
export const onStartWait = (listener: (wait: StartWait | undefined) => void): (() => void) => {
  startWaitListeners.add(listener);
  listener(startWait);
  return () => {
    startWaitListeners.delete(listener);
  };
};

/** Why the backend could not start, or stopped. */
export class BackendStartError extends Error {
  readonly reason: BackendStartReason;

  constructor(reason: BackendStartReason, message: string) {
    super(message);
    this.name = 'BackendStartError';
    this.reason = reason;
  }
}

/** The running backend, as the app holds it. */
export type AppBackend = {
  client: BackendClient;
  replica: Replica;
  /** Every account on this device. Open for as long as the app runs. */
  accounts: KeyedStore<AccountSummary>;
  /** The account that was open last, if the backend remembers one. */
  lastActive: string | undefined;
  /** What this host can do beyond the protocol's basics. */
  capabilities: readonly Capability[];
  /**
   * Hears when the backend stops after it started: it broke, or a newer
   * version of the app took over. The returned function stops listening.
   */
  onLost: (listener: (error: BackendStartError) => void) => () => void;
};

/**
 * An account that has a session, as opposed to a login in progress. A login
 * that never signed anyone in and is being removed (one left unfinished,
 * which the backend forgets when it starts, as while the browser is away at
 * a single sign-on provider) has none either.
 */
export const isLoggedIn = (account: AccountSummary): boolean =>
  account.phase !== 'pending' && !(account.cleaning?.removing && !account.userId);

export const loggedInAccounts = (accounts: readonly AccountSummary[]): AccountSummary[] =>
  accounts.filter(isLoggedIn).sort((a, b) => a.order - b.order);

/** The account the app opens to. */
export const pickActiveAccount = (
  accounts: readonly AccountSummary[],
  preferred: string | undefined
): AccountSummary | undefined => {
  const loggedIn = loggedInAccounts(accounts);
  return loggedIn.find((account) => account.account === preferred) ?? loggedIn[0];
};

/**
 * Runs `then` once the account its homeserver deleted (`userId`) is gone from
 * this device: the backend finishes its removal after it started, and the
 * user is told it is removed only once it is. While it is listed, it is the
 * one listed under that ID or, without one, a deletion being removed.
 */
export const whenDeletedGone = (
  store: Pick<KeyedStore<AccountSummary>, 'all' | 'subscribe'>,
  userId: string | undefined,
  then: () => void
): void => {
  const listed = () =>
    store
      .all()
      .some((one) => (userId !== undefined && one.userId === userId) || one.cleaning?.deleted);
  if (!listed()) {
    then();
    return;
  }
  const stop = store.subscribe(() => {
    if (listed()) return;
    stop();
    then();
  });
};

/**
 * Tells the removals the backend noted (`AppState::sessionsLeft`), each once
 * here, and has the backend forget each only once it was shown: a deletion
 * once its account is gone from the list (`whenDeletedGone`), so that a
 * page closed before that leaves it to tell at the next start.
 */
export const sessionsLeftTeller = (
  accounts: Pick<KeyedStore<AccountSummary>, 'all' | 'subscribe'>,
  dismiss: (told: SessionLeftNote[]) => Promise<void>,
  announce: typeof announceSessionLeft = announceSessionLeft
): ((sessionsLeft: SessionLeftNote[] | undefined) => void) => {
  const told = new Set<string>();
  return (sessionsLeft) => {
    (sessionsLeft ?? [])
      .filter((left) => !told.has(JSON.stringify(left)))
      .forEach((left) => {
        told.add(JSON.stringify(left));
        const show = () => {
          announce({
            account: left.userId ?? '',
            userId: left.userId,
            neverReached: left.neverReached,
            // A deletion the homeserver confirmed, whose removal from this
            // device the backend finishes by itself.
            deleted: left.deleted ? 'confirmed' : undefined,
          });
          dismiss([left]).catch(() => undefined);
        };
        if (left.deleted) whenDeletedGone(accounts, left.userId, show);
        else show();
      });
  };
};

/** `patient`: asked when the store is silent for long, whether to wait on. */
export const waitForStore = (
  replica: Replica,
  store: KeyedStore<AccountSummary>,
  patient: () => boolean = () => false
): Promise<void> =>
  new Promise((resolve, reject) => {
    let stop = () => {};
    let stopSilent = () => {};
    const check = () => {
      if (store.status === 'ready') resolve();
      else if (store.status === 'ended') reject(store.error);
      else if (!patient() && replica.silent().includes(store)) {
        reject(new BackendStartError('failed', 'Dirac did not receive the account list in time.'));
      } else return;
      stop();
      stopSilent();
    };
    stop = store.subscribe(check);
    stopSilent = replica.onSilent(check);
    check();
  });

let starting: Promise<AppBackend> | undefined;

/**
 * Starts the backend. `forget` is called once a backend that started is
 * lost, so that the next start makes a new one instead of handing out the
 * lost one.
 */
const start = async (
  forget: () => void,
  onFailure: (close: () => void) => void
): Promise<AppBackend> => {
  // The desktop and mobile apps run the backend natively, in their own
  // process; a Dirac server runs it for every tab it serves; the web app
  // runs it in workers that every tab shares.
  const runs = backendRuns();
  const native = runs === 'app';
  // The page runs on a storage that keeps nothing: settings, drafts and
  // every change would be lost without a word. Only where the app keeps the
  // page's storage (its window and its browser tabs) is there a problem.
  const pageStorage = pageStorageStartProblem(pageStorageProblem());
  if (pageStorage) throw new BackendStartError(pageStorage.reason, pageStorage.message);
  const server = runs === 'server';
  // What the page shows until the backend answers. A native backend answers
  // as soon as its stores are open, and a server's is running already.
  const reading: Promise<KeptStart | undefined> =
    native || server ? Promise.resolve(undefined) : readKeptStart().catch(() => undefined);
  const claim = native || server ? 'mine' : await claimBackend();
  if (claim === 'taken') {
    throw new BackendStartError('otherTab', 'Dirac is already open in another tab.');
  }
  if (claim === 'unsupported') {
    throw new BackendStartError('unsupported', 'This browser cannot keep Dirac to one tab.');
  }
  let fatal: ((error: BackendStartError) => void) | undefined;
  const failed = new Promise<never>((_, reject) => {
    fatal = reject;
  });
  // Before the start ends, what stops the backend fails the start; after,
  // it goes to whoever listens.
  const lostListeners = new Set<(error: BackendStartError) => void>();
  let lost: BackendStartError | undefined;
  let running = false;
  /** The page shows what was kept of an earlier run, and the backend has not answered yet. */
  let showing = false;
  let transport: Transport | undefined;
  let replica: Replica | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    replica?.close();
    transport?.close?.();
  };
  onFailure(close);
  const stop = (error: BackendStartError) => {
    if (lost && lost.reason !== 'blocked') return;
    lost = error;
    fatal?.(error);
    lostListeners.forEach((listener) => listener(error));
    if (error.reason !== 'blocked') {
      forget();
      // Closed once whatever reported the loss has finished with it.
      queueMicrotask(close);
    }
  };
  let freeze: ((message: string) => void) | undefined;
  // A newer version took the backend over and this tab cannot move to it.
  // Before the app shows anything, the start fails; after, what it shows
  // stays, and it says beside it that the tab needs a reload (`onFrozen`).
  const updated = () => {
    if ((running || showing) && freeze) {
      freeze('Dirac was updated in another tab. Reload this tab to go on.');
      return;
    }
    noteWebReloadRequired();
    stop(new BackendStartError('updated', 'Dirac was updated in another tab.'));
  };
  if (native) {
    transport = new TauriTransport({
      onFatal: (error) => {
        // The data's key is lost or out of reach: the page says what the
        // user can do (`ConfigConfig.tsx`).
        const store = storeProblem(error);
        stop(
          store
            ? new BackendStartError(store.problem, store.message)
            : new BackendStartError('failed', error)
        );
      },
    });
  } else if (server) {
    transport = new ServerTransport({
      onConnection: setServerConnection,
      // A server updated while this tab was away may speak another version
      // of the protocol: the client checks before it opens the streams
      // again, and freezes if it does (`BackendClient.reattached`).
      onSignedOut: () => window.location.assign(`${SERVER_BASE}/signin`),
    });
  } else {
    transport = new WebTransport({
      onFatal: (worker, error) =>
        stop(
          new BackendStartError(
            error.includes('IndexedDB is unavailable') ? 'storage' : 'failed',
            `${worker}: ${error}`
          )
        ),
      onUpdated: updated,
      onAssetLoadFailure: noteWebReloadRequired,
      onBlocked: (why) => {
        // Before the start ends, it waits: the backend starts once the
        // other tab lets go, and answers what this tab asked meanwhile. A
        // tab that runs already (one that moved to a newer build's workers
        // as they start) waits the same way, with what it shows kept.
        if (running) return;
        setStartWait(
          ({ call: 'callElsewhere', sends: 'sendingElsewhere', older: 'olderVersion' } as const)[
            why
          ]
        );
      },
    });
  }
  const client = new BackendClient(transport);
  freeze = (message) => client.freeze(message);
  client.onFrozen(() => {
    if (!native) noteBackendGone();
  });
  replica = new Replica(client);

  const theReplica = replica;
  const accounts = theReplica.store('accounts', {}, undefined, undefined);
  // With a kept start on the screen, a backend that takes long is waited for:
  // the page says beside it that something has not loaded (`SyncStatus`).
  const insist = async <T>(ask: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await ask();
      } catch (error) {
        const late = (error as { code?: string } | undefined)?.code === 'timeout';
        if (!late || !showing || closed) throw error;
      }
    }
  };
  // What has to come from the backend itself, and what goes by its answer:
  // nothing is removed, told or counted on the say of a kept start.
  const answers = async () => {
    const hello = await Promise.race([
      insist(() => client.request('app.hello', { protocolVersion: PROTOCOL_VERSION })).catch(
        (error) => {
          // A backend of another version of the app.
          if (error?.code === 'unsupported') {
            if (!native) noteWebReloadRequired();
            throw new BackendStartError(
              'updated',
              `This tab and the backend are different versions of Dirac: ${error.message}`
            );
          }
          throw error;
        }
      ),
      failed,
    ]);
    theReplica.retain(accounts);
    const [state] = await Promise.race([
      Promise.all([
        insist(() => client.request('app.state', {})),
        waitForStore(theReplica, accounts, () => showing),
      ]),
      failed,
    ]);
    running = true;
    showing = false;
    setStartWait(undefined);
    // What a login's searches found goes with it, whichever tab removed it.
    dropSearchesOfLoginsGone(
      queryClient,
      () => accounts.all(),
      (listener) => accounts.subscribe(listener)
    );
    // The emoji usage v1.9.3 kept in this browser, some of which it may never
    // have written to the account's data.
    importEmojiUsageOfAccounts(
      () => window.localStorage,
      (entries, account) => client.request('emoji.importUsage', { entries }, account),
      () => accounts.all(),
      (listener) => accounts.subscribe(listener)
    );
    // What this view keeps of a sign-in that ended goes with it, whichever
    // view ended it: a new sign-in of the same user starts afresh.
    const signIns = theReplica;
    onSignInsChanged(({ ended }) =>
      ended.forEach(({ account, signIn }) => {
        signIns.forgetSignIn(account, signIn);
        // And what its queries fetched (events, notifications, profiles).
        dropAccountQueries(queryClient, account);
      })
    );
    watchSignIns(
      () => accounts.all(),
      (listener) => accounts.subscribe(listener)
    );
    // Each account's sync state, as it changes, for Copy Diagnostics.
    watchSyncDiagnostics(
      () => accounts.all(),
      (listener) => accounts.subscribe(listener)
    );
    // How often a homeserver that is away is asked whether it is back.
    if (globalThis.document) tellInView(theReplica, accounts, document);
    // Back online, or on another network: the connections made before are dead,
    // which can take the sync half a minute to find out.
    globalThis.window?.addEventListener('online', () =>
      loggedInAccounts(accounts.all()).forEach(({ account }) => {
        client.request('session.networkChanged', {}, account).catch(() => undefined);
      })
    );
    // Removals the backend noted to tell (finished at its start, whose session
    // may remain, or of an account its homeserver deleted, whichever process
    // or tab removed it): told at the start and whenever an account leaves the
    // list, each once here, and forgotten once it was shown.
    const tell = sessionsLeftTeller(accounts, (told) =>
      client.request('app.dismissSessionsLeft', { told }).then(() => undefined)
    );
    tell(state.sessionsLeft);
    let listedAccounts = new Set(accounts.all().map((summary) => summary.account));
    let looking = Promise.resolve();
    accounts.subscribe(() => {
      const now = new Set(accounts.all().map((summary) => summary.account));
      const left = [...listedAccounts].some((account) => !now.has(account));
      listedAccounts = now;
      if (!left) return;
      looking = looking
        .then(() => client.request('app.state', {}))
        .then((later) => tell(later.sessionsLeft))
        .catch(() => undefined);
    });
    // What the page kept of sign-ins the backend removed, whichever process
    // or tab removed them, goes from the moment the backend answers, whatever
    // screen opens.
    import('../utils/accountRemoval')
      .then(({ watchRetired }) => watchRetired({ client, accounts }))
      .catch(() => undefined);
    return { capabilities: hello.capabilities, lastActive: state.lastActive };
  };
  const answered = answers();
  const kept = await Promise.race([reading, answered.then(() => undefined)]);
  let shown: Pick<AppBackend, 'capabilities' | 'lastActive'>;
  if (kept && !lost && showKeptStart(theReplica, kept)) {
    shown = { capabilities: kept.capabilities, lastActive: kept.lastActive };
    // The page runs from here on: a start that fails now is a backend lost.
    showing = true;
    answered.catch((error) => {
      if (client.isFrozen() || (lost && lost.reason !== 'blocked')) return;
      if (!(error instanceof BackendStartError)) {
        stop(new BackendStartError('failed', error instanceof Error ? error.message : `${error}`));
      } else if (error.reason === 'updated') updated();
      else stop(error);
    });
  } else shown = await answered;
  return {
    client,
    replica,
    accounts,
    ...shown,
    onLost: (listener) => {
      // Lost before anyone listened: told at once.
      if (lost && lost.reason !== 'blocked') {
        const error = lost;
        queueMicrotask(() => listener(error));
      }
      lostListeners.add(listener);
      return () => {
        lostListeners.delete(listener);
      };
    },
  };
};

/** Starts the backend once; every caller gets the same one. */
export const startBackend = (): Promise<AppBackend> => {
  if (!starting) {
    let dispose: (() => void) | undefined;
    const attempt: Promise<AppBackend> = start(
      () => {
        if (starting === attempt) starting = undefined;
      },
      (close) => {
        dispose = close;
      }
    ).catch((error) => {
      dispose?.();
      if (starting === attempt) {
        starting = undefined;
        setStartWait(undefined);
      }
      throw error;
    });
    starting = attempt;
  }
  return starting;
};

/**
 * Resolves once the account is logged in and known to the registry, which
 * is a moment after its login command returns, or once it failed to start
 * (the client then says why). Rejects when the account goes away after it
 * was listed, or the backend is lost: a fresh login never waits forever.
 */
export const waitForAccount = (
  backend: AppBackend,
  account: string,
  signIn?: string
): Promise<void> =>
  new Promise((resolve, reject) => {
    let seen = false;
    let stopLost = () => {};
    let stop = () => {};
    const settle = (error?: Error) => {
      stop();
      stopLost();
      if (error) reject(error);
      else resolve();
    };
    const check = (): boolean => {
      const summary = backend.accounts.get(account);
      if (summary === undefined) {
        if (!seen) return false;
        settle(new Error(`${account} was removed from this device as it started.`));
        return true;
      }
      seen = true;
      if (signIn !== undefined && summary.signIn !== signIn) return false;
      if (summary.phase !== 'ready' && summary.phase !== 'failed') return false;
      settle();
      return true;
    };
    if (check()) return;
    stop = backend.accounts.subscribe(() => {
      check();
    });
    stopLost = backend.onLost((error) => settle(error));
  });

/** What can open for this account, or whether it still needs time to start. */
export const accountOpening = (account: AccountSummary) => {
  if (
    account.cleaning ||
    account.attention === 'teardownUnfinished' ||
    account.deletion === 'confirmed'
  ) {
    return 'signingOut';
  }
  if (account.attention === 'clearUnfinished') return 'clearUnfinished';
  if (
    account.phase === 'failed' ||
    account.attention === 'loggedOut' ||
    account.attention === 'softLogout' ||
    account.attention === 'startFailed'
  ) {
    return 'sessionEnded';
  }
  return account.phase === 'ready' ? 'ready' : 'waiting';
};

/** Whether the account's rooms and settings can be opened. */
export const showableAccount = (account: AccountSummary | undefined): boolean =>
  account !== undefined && accountOpening(account) === 'ready';
