import { useCallback, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { AccountSummary } from '../../backend/protocol.gen';
import type { StreamStore } from '../../backend/replica';
import { useAppBackend } from '../components/BackendLoader';
import { AppBackend, isLoggedIn, pickActiveAccount } from '../state/backend';
import {
  AccountDestination,
  AccountView,
  SwitchOutcome,
  destinationPath,
  dropPendingSwitch,
  endPendingSwitch,
  samePath,
  startPendingSwitch,
  switchState,
} from '../state/accountSwitch';
import { readNavToActivePath } from '../state/navToActivePath';
import { setLastActivePath } from '../pages/lastActivePath';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../features/recovery/backupChoice';
import { AccountDataEvent } from '../../types/matrix/accountData';

export type { AccountDestination, SwitchOutcome } from '../state/accountSwitch';

/**
 * How long a switch waits for an account to have its rooms on hand before
 * it shows the account anyway, with the loading screen. An account that
 * syncs in the background has them at once.
 */
const READY_WAIT_MS = 8000;

/** How long the switch waits for the client to show the account. */
const SHOWN_WAIT_MS = 5000;

// One for the whole app: any switch supersedes one still on its way, from
// whichever component it came.
let latest = 0;

const whenSettled = (check: () => boolean, stores: StreamStore[], ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (check()) {
      resolve();
      return;
    }
    let timer = 0;
    const stops: Array<() => void> = [];
    const done = () => {
      window.clearTimeout(timer);
      stops.forEach((stop) => stop());
      resolve();
    };
    stores.forEach((store) =>
      stops.push(
        store.subscribe(() => {
          if (check()) done();
        })
      )
    );
    timer = window.setTimeout(done, ms);
  });

/**
 * Opens what the client of an account reads before it shows anything, so
 * that it shows the account from its first frame. Returns the stores and
 * how to let them go; they stay open a moment longer by themselves, until
 * the client has them.
 */
export const warmAccount = (backend: AppBackend, summary: AccountSummary) => {
  const { replica } = backend;
  const { account, signIn } = summary;
  const session = replica.store('session', {}, account, signIn);
  const rooms = replica.store('rooms', {}, account, signIn);
  const spaces = replica.store('spaces', {}, account, signIn);
  const stores: StreamStore[] = [
    session,
    rooms,
    spaces,
    replica.store('typingRooms', {}, account, signIn),
    replica.store('keyBackup', {}, account, signIn),
    replica.store('accountData', { type: KEY_BACKUP_EVENT }, account, signIn),
    replica.store('accountData', { type: BACKUP_DISABLED_EVENT }, account, signIn),
    // What the rail shows of the account: its space order and folders, and
    // what its verification mark reads.
    replica.store('accountData', { type: AccountDataEvent.CinnySpaces }, account, signIn),
    replica.store('devices', {}, account, signIn),
  ];
  stores.forEach((store) => replica.retain(store));
  const ready = () => {
    const now = backend.accounts.get(account);
    const value = session.get();
    return (
      now?.phase === 'ready' &&
      !!now.slot &&
      !!value?.homeserver &&
      rooms.status === 'ready' &&
      spaces.status !== 'loading' &&
      (value.roomListLoaded || rooms.all().length > 0)
    );
  };
  return {
    rooms,
    spaces,
    stores,
    ready,
    release: () => stores.forEach((store) => replica.release(store)),
  };
};

const accountView = (
  summary: AccountSummary,
  rooms: ReturnType<typeof warmAccount>['rooms'],
  spaces: ReturnType<typeof warmAccount>['spaces'],
  mobile: boolean
): AccountView => ({
  rooms: { get: rooms.get, all: rooms.all },
  spaces: spaces.all(),
  savedPath: (navId) => readNavToActivePath(summary.account, navId),
  mobile,
});

/**
 * Keeps what the client of every other signed-in account reads first open,
 * so that a switch to any of them, also by Back or Forward, shows it from
 * its first frame. Each account syncs anyway; this only listens.
 */
export const useWarmAccounts = (accounts: readonly AccountSummary[], shown?: string) => {
  const backend = useAppBackend();
  const key = accounts
    .filter((summary) => summary.account !== shown && isLoggedIn(summary) && !summary.cleaning)
    .map((summary) => `${summary.account}\n${summary.signIn ?? ''}`)
    .sort()
    .join('\n\n');
  useEffect(() => {
    if (!key) return undefined;
    const warm = key.split('\n\n').map((entry) => {
      const [account, signIn] = entry.split('\n');
      const summary = backend.accounts.get(account);
      return summary && summary.signIn === (signIn || undefined)
        ? warmAccount(backend, summary)
        : undefined;
    });
    return () => warm.forEach((entry) => entry?.release());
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
 * render. Several switches in a row: the last one wins, the others resolve
 * as `superseded`. A switch that fails leaves the open account where it was.
 * `replace` replaces the current history entry instead of adding one.
 *
 * Works anywhere below the router, also outside the signed-in pages (the
 * sign-in pages after Add Account).
 */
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

  return useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: { replace?: boolean }
    ): Promise<SwitchOutcome> => {
      latest += 1;
      const attempt = latest;
      // A switch still on its way is dropped at once: the open account
      // stays until this one is ready.
      dropPendingSwitch();
      const summary = backend.accounts.get(account);
      if (!summary) {
        return {
          status: 'failed',
          reason: 'unknown',
          message: `${account} is not on this device.`,
        };
      }
      if (!isLoggedIn(summary) || summary.cleaning) {
        return {
          status: 'failed',
          reason: 'unavailable',
          message: `${summary.userId ?? account} cannot be opened now.`,
        };
      }
      const open = pickActiveAccount(backend.accounts.all(), backend.lastActive)?.account;
      const switching = open !== account;
      const warm = warmAccount(backend, summary);
      try {
        if (switching) {
          try {
            await backend.client.request('accounts.setActive', { account });
          } catch (error) {
            if (attempt !== latest) return { status: 'superseded' };
            return {
              status: 'failed',
              reason: 'refused',
              message: error instanceof Error ? error.message : String(error),
            };
          }
          if (attempt !== latest) return { status: 'superseded' };
          await whenSettled(warm.ready, warm.stores, READY_WAIT_MS);
        } else {
          await whenSettled(
            () => warm.rooms.status !== 'loading' && warm.spaces.status !== 'loading',
            warm.stores,
            READY_WAIT_MS
          );
        }
        if (attempt !== latest) return { status: 'superseded' };
        const path = destinationPath(
          accountView(summary, warm.rooms, warm.spaces, mobile),
          destination
        );
        // Another account at the same address is a step of its own, which Back
        // undoes; the same account at the same address is not.
        const replace = options?.replace || (!switching && samePath(path, here.current.path));
        if (!switching) {
          navigate(path, { replace, state: switchState(account) });
          return { status: 'opened', account, path };
        }
        // Where the account opens next time, also if this tab closes now.
        setLastActivePath(account, path);
        const shown = await new Promise<boolean>((resolve) => {
          // A navigation that never happens (a page held it back) leaves
          // the open account as it is.
          const timer = window.setTimeout(() => endPendingSwitch(attempt, false), SHOWN_WAIT_MS);
          startPendingSwitch({
            seq: attempt,
            account,
            path,
            fromKey: here.current.key,
            settle: (ok) => {
              window.clearTimeout(timer);
              resolve(ok);
            },
          });
          navigate(path, { replace, state: switchState(account) });
        });
        if (!shown || attempt !== latest) return { status: 'superseded' };
        return { status: 'opened', account, path };
      } finally {
        warm.release();
      }
    },
    [backend, navigate, mobile]
  );
};

/** What `useSwitchAccount` returns. */
export type SwitchAccount = ReturnType<typeof useSwitchAccount>;
