import { BackendClient } from '../../backend/client';
import { AccountSummary, Capability, PROTOCOL_VERSION } from '../../backend/protocol.gen';
import { KeyedStore, Replica } from '../../backend/replica';
import { WebTransport, claimBackend } from '../../backend/webTransport';
import { TauriTransport, nativeHostAvailable } from '../../backend/tauriTransport';
import type { Transport } from '../../backend/client';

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
};

/** Why the backend could not start. */
export class BackendStartError extends Error {
  /**
   * `otherTab`: this browser cannot share the backend between tabs, and
   * another tab already runs it.
   */
  readonly reason: 'otherTab' | 'failed';

  constructor(reason: 'otherTab' | 'failed', message: string) {
    super(message);
    this.name = 'BackendStartError';
    this.reason = reason;
  }
}

/** An account that has a session, as opposed to a login in progress. */
export const isLoggedIn = (account: AccountSummary): boolean => account.phase !== 'pending';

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

const waitForStore = (replica: Replica, store: KeyedStore<AccountSummary>): Promise<void> =>
  new Promise((resolve, reject) => {
    const check = () => {
      if (store.status === 'ready') resolve();
      else if (store.status === 'ended') reject(store.error);
      else return false;
      return true;
    };
    if (check()) return;
    const stop = store.subscribe(() => {
      if (check()) stop();
    });
  });

let starting: Promise<AppBackend> | undefined;

const start = async (): Promise<AppBackend> => {
  // The desktop and mobile apps run the backend natively, in their own
  // process; the web app runs it in workers that every tab shares.
  const native = nativeHostAvailable();
  if (!native && !(await claimBackend())) {
    throw new BackendStartError('otherTab', 'Dirac is already open in another tab.');
  }
  let fatal: ((error: Error) => void) | undefined;
  const failed = new Promise<never>((_, reject) => {
    fatal = reject;
  });
  const transport: Transport = native
    ? new TauriTransport({
        onFatal: (error) => fatal?.(new BackendStartError('failed', error)),
      })
    : new WebTransport({
        onFatal: (worker, error) => fatal?.(new BackendStartError('failed', `${worker}: ${error}`)),
      });
  const client = new BackendClient(transport);
  const replica = new Replica(client);

  const hello = await Promise.race([
    client.request('app.hello', { protocolVersion: PROTOCOL_VERSION }),
    failed,
  ]);
  const accounts = replica.store('accounts', {}, undefined);
  replica.retain(accounts);
  const [state] = await Promise.race([
    Promise.all([client.request('app.state', {}), waitForStore(replica, accounts)]),
    failed,
  ]);
  return {
    client,
    replica,
    accounts,
    lastActive: state.lastActive,
    capabilities: hello.capabilities,
  };
};

/** Starts the backend once; every caller gets the same one. */
export const startBackend = (): Promise<AppBackend> => {
  if (!starting) {
    starting = start().catch((error) => {
      starting = undefined;
      throw error;
    });
  }
  return starting;
};

/**
 * Resolves once the account is logged in and known to the registry, which
 * is a moment after its login command returns.
 */
export const waitForAccount = (backend: AppBackend, account: string): Promise<void> =>
  new Promise((resolve) => {
    const ready = () => {
      const summary = backend.accounts.get(account);
      return summary !== undefined && summary.phase === 'ready';
    };
    if (ready()) {
      resolve();
      return;
    }
    const stop = backend.accounts.subscribe(() => {
      if (!ready()) return;
      stop();
      resolve();
    });
  });
