import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { AccountSummary } from '../../backend/protocol.gen';
import type { StreamStore } from '../../backend/replica';
import { useAppBackend } from '../components/BackendLoader';
import { AppBackend, pickActiveAccount, showableAccount } from '../state/backend';
import {
  AccountDestination,
  AccountView,
  SwitchOutcome,
  destinationPath,
  dropPendingSwitch,
  endPendingSwitch,
  reportSwitchFailure,
  samePath,
  startPendingSwitch,
  switchState,
} from '../state/accountSwitch';
import { readNavToActivePath } from '../state/navToActivePath';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../features/recovery/backupChoice';
import { AccountDataEvent } from '../../types/matrix/accountData';

export type { AccountDestination, SwitchOutcome } from '../state/accountSwitch';

/**
 * How long a switch waits for an account to have its rooms on hand. An
 * account that syncs in the background has them at once; one that is still
 * restoring after this is not switched to, and the open account stays.
 */
const READY_WAIT_MS = 8000;

/** How long the switch waits for the client to show the account. */
const SHOWN_WAIT_MS = 5000;

// One for the whole app: any switch supersedes one still on its way, from
// whichever component it came, and lets go of what it opened at once.
let latest = 0;
let abortLatest: (() => void) | undefined;

const unavailable = (summary: AccountSummary | undefined, account: string): SwitchOutcome => ({
  status: 'failed',
  reason: summary ? 'unavailable' : 'unknown',
  message: summary
    ? `${summary.userId ?? account} cannot be opened now.`
    : `${account} is not on this device.`,
});

/** The same sign-in of the account, still one that can be shown. */
const stillShowable = (backend: AppBackend, summary: AccountSummary): boolean => {
  const now = backend.accounts.get(summary.account);
  return showableAccount(now) && now?.signIn === summary.signIn;
};

/**
 * What the rail shows of an account that is not on the screen: kept open for
 * every signed-in account (its session for its mark, its rooms and spaces
 * for its tiles and counts, its saved space order and folders).
 */
const railStores = (backend: AppBackend, summary: AccountSummary) => {
  const { replica } = backend;
  const { account, signIn } = summary;
  const session = replica.store('session', {}, account, signIn);
  const rooms = replica.store('rooms', {}, account, signIn);
  const spaces = replica.store('spaces', {}, account, signIn);
  const order = replica.store(
    'accountData',
    { type: AccountDataEvent.CinnySpaces },
    account,
    signIn
  );
  const all: StreamStore[] = [session, rooms, spaces, order];
  return { session, rooms, spaces, all };
};

/**
 * What the client of an account reads before it shows anything, beyond what
 * the rail keeps: opened for the account a switch goes to, and let go as
 * soon as that switch is over or loses.
 */
const clientStores = (backend: AppBackend, summary: AccountSummary): StreamStore[] => {
  const { replica } = backend;
  const { account, signIn } = summary;
  return [
    replica.store('typingRooms', {}, account, signIn),
    replica.store('keyBackup', {}, account, signIn),
    replica.store('accountData', { type: KEY_BACKUP_EVENT }, account, signIn),
    replica.store('accountData', { type: BACKUP_DISABLED_EVENT }, account, signIn),
  ];
};

type Wait = 'ready' | 'invalid' | 'timeout' | 'aborted';

/**
 * Waits until `ready`, until the account stops being the one asked for
 * (signed out, removed, cleared, signed in again), until `ms` pass, or until
 * `signal` says a newer switch took over.
 */
const waitFor = (
  backend: AppBackend,
  summary: AccountSummary,
  ready: () => boolean,
  stores: StreamStore[],
  ms: number,
  signal: { aborted: boolean; onAbort?: () => void }
): Promise<Wait> =>
  new Promise((resolve) => {
    const check = (): Wait | undefined => {
      if (signal.aborted) return 'aborted';
      if (!stillShowable(backend, summary)) return 'invalid';
      return ready() ? 'ready' : undefined;
    };
    const first = check();
    if (first) {
      resolve(first);
      return;
    }
    const stops: Array<() => void> = [];
    let timer = 0;
    const done = (result: Wait) => {
      window.clearTimeout(timer);
      stops.forEach((stop) => stop());
      // eslint-disable-next-line no-param-reassign
      signal.onAbort = undefined;
      resolve(result);
    };
    const recheck = () => {
      const result = check();
      if (result) done(result);
    };
    [...stores, backend.accounts].forEach((store) => stops.push(store.subscribe(recheck)));
    // eslint-disable-next-line no-param-reassign
    signal.onAbort = () => done('aborted');
    timer = window.setTimeout(() => done('timeout'), ms);
  });

const accountView = (
  summary: AccountSummary,
  rail: ReturnType<typeof railStores>,
  mobile: boolean
): AccountView => ({
  rooms: { get: rail.rooms.get, all: rail.rooms.all },
  spaces: rail.spaces.all(),
  savedPath: (navId) => readNavToActivePath(summary.account, navId),
  mobile,
});

/**
 * Keeps what the rail shows of every other signed-in account open (see
 * `railStores`), and only that: a switch opens the rest for its target.
 */
export const useWarmAccounts = (accounts: readonly AccountSummary[], shown?: string) => {
  const backend = useAppBackend();
  const key = accounts
    .filter((summary) => summary.account !== shown && showableAccount(summary))
    .map((summary) => `${summary.account}\n${summary.signIn ?? ''}`)
    .sort()
    .join('\n\n');
  useEffect(() => {
    if (!key) return undefined;
    const held = key.split('\n\n').flatMap((entry) => {
      const [account, signIn] = entry.split('\n');
      const summary = backend.accounts.get(account);
      if (!summary || summary.signIn !== (signIn || undefined)) return [];
      const stores = railStores(backend, summary).all;
      stores.forEach((store) => backend.replica.retain(store));
      return stores;
    });
    return () => held.forEach((store) => backend.replica.release(store));
  }, [backend, key]);
};

/**
 * The one way to open an account at a destination: the rail, Add Account,
 * notification clicks and links into another account all use it.
 *
 * `switchTo(account, destination)` makes `account` (an MXID, as in
 * `AccountSummary.account`) the open account and opens `destination` in it,
 * at an address worked out from that account's own rooms and spaces. The
 * account already open is opened at the destination without a switch.
 *
 * The account that is open stays on the screen until the other one has its
 * rooms on hand; then both the account and the address change in one
 * render. An account that cannot be shown, or does not get ready in time,
 * is not switched to: `failed`, and the open account stays as it was.
 * Several switches in a row, or the user going elsewhere meanwhile: the last
 * one wins, the others resolve as `superseded` and leave nothing behind.
 * Which account opens next time is recorded only once it is on the screen.
 * `replace` replaces the current history entry instead of adding one.
 *
 * Works anywhere below the router, also outside the signed-in pages (the
 * sign-in pages after Add Account).
 */
/**
 * The key of the history entry the browser is on, as the router keeps it in
 * the entry's state: read when asked, not from a render. A switch asked for
 * from a page that has gone since (Add Account's dialog, closed over the
 * page under it before the new account is ready) still sees where the user
 * is now. `fallback` where the entry has no key of the router's (the first
 * one), which is then the rendered location's.
 */
const entryKey = (fallback: string): string => {
  const state = window.history.state as { key?: unknown } | null;
  return typeof state?.key === 'string' ? state.key : fallback;
};

export const useSwitchAccount = () => {
  const backend = useAppBackend();
  const navigate = useNavigate();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const location = useLocation();
  const here = useRef({ path: '', key: '' });
  here.current = {
    path: location.pathname + location.search + location.hash,
    key: location.key,
  };

  const attemptSwitch = useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: { replace?: boolean }
    ): Promise<SwitchOutcome> => {
      latest += 1;
      const attempt = latest;
      abortLatest?.();
      // A switch still on its way is dropped at once: the open account
      // stays until this one is ready.
      dropPendingSwitch();
      const signal: { aborted: boolean; onAbort?: () => void } = { aborted: false };
      abortLatest = () => {
        signal.aborted = true;
        signal.onAbort?.();
      };
      const startKey = entryKey(here.current.key);

      const summary = backend.accounts.get(account);
      if (!summary || !showableAccount(summary)) return unavailable(summary, account);
      const open = pickActiveAccount(backend.accounts.all(), backend.lastActive)?.account;
      const switching = open !== account;

      const rail = railStores(backend, summary);
      const client = switching ? clientStores(backend, summary) : [];
      const held = [...rail.all, ...client];
      held.forEach((store) => backend.replica.retain(store));
      try {
        const { session, rooms, spaces } = rail;
        const ready = switching
          ? () => {
              const value = session.get();
              return (
                !!value?.homeserver &&
                !!backend.accounts.get(account)?.slot &&
                rooms.status === 'ready' &&
                spaces.status !== 'loading' &&
                (value.roomListLoaded || rooms.all().length > 0)
              );
            }
          : () => rooms.status !== 'loading' && spaces.status !== 'loading';
        const waited = await waitFor(backend, summary, ready, held, READY_WAIT_MS, signal);
        if (waited === 'aborted' || attempt !== latest) return { status: 'superseded' };
        if (waited === 'invalid' || (waited === 'timeout' && switching)) {
          return unavailable(backend.accounts.get(account), account);
        }
        // The user went elsewhere while the account got ready.
        if (entryKey(here.current.key) !== startKey) return { status: 'superseded' };
        // Checked again right before the address changes.
        if (!stillShowable(backend, summary)) {
          return unavailable(backend.accounts.get(account), account);
        }
        const path = destinationPath(accountView(summary, rail, mobile), destination);
        const state = switchState(account, summary.signIn);
        if (!switching) {
          const replace = options?.replace || samePath(path, here.current.path);
          navigate(path, { replace, state, flushSync: true });
          return { status: 'opened', account, path };
        }
        const shown = await new Promise<boolean>((resolve) => {
          // A navigation that never happens (a page held it back) leaves
          // the open account as it is.
          const timer = window.setTimeout(() => endPendingSwitch(attempt, false), SHOWN_WAIT_MS);
          startPendingSwitch({
            seq: attempt,
            account,
            signIn: summary.signIn,
            path,
            fromKey: entryKey(here.current.key),
            settle: (ok) => {
              window.clearTimeout(timer);
              resolve(ok);
            },
          });
          // The account and the address change in the same render, which
          // the router commits before it returns.
          navigate(path, { replace: options?.replace, state, flushSync: true });
        });
        if (!shown || attempt !== latest) return { status: 'superseded' };
        return { status: 'opened', account, path };
      } finally {
        held.forEach((store) => backend.replica.release(store));
        if (attempt === latest) abortLatest = undefined;
      }
    },
    [backend, navigate, mobile]
  );

  return useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: { replace?: boolean }
    ): Promise<SwitchOutcome> => {
      const outcome = await attemptSwitch(account, destination, options);
      // Said where the user clicked: the rail shows the last failure.
      if (outcome.status === 'failed') reportSwitchFailure(outcome.message);
      else if (outcome.status === 'opened') reportSwitchFailure(undefined);
      return outcome;
    },
    [attemptSwitch]
  );
};

/** What `useSwitchAccount` returns. */
export type SwitchAccount = ReturnType<typeof useSwitchAccount>;
