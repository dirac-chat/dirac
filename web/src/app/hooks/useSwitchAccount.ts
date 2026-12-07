import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AccountSummary } from '../../backend/protocol.gen';
import type { StreamStore } from '../../backend/replica';
import { useAppBackend } from '../components/BackendLoader';
import { AppBackend, isLoggedIn, pickActiveAccount } from '../state/backend';
import {
  AccountDestination,
  AccountView,
  SwitchOutcome,
  destinationPath,
} from '../state/accountSwitch';
import { readNavToActivePath } from '../state/navToActivePath';
import { setLastActivePath } from '../pages/lastActivePath';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';

export type { AccountDestination, SwitchOutcome } from '../state/accountSwitch';

/** How long a switch waits for the rooms of an account no view has open. */
const VIEW_WAIT_MS = 2000;

// One for the whole app: any switch supersedes one still on its way, from
// whichever component it came.
let latest = 0;

const whenReady = (store: StreamStore, ms: number): Promise<void> =>
  new Promise((resolve) => {
    if (store.status !== 'loading') {
      resolve();
      return;
    }
    let timer = 0;
    const stop = store.subscribe(() => {
      if (store.status === 'loading') return;
      window.clearTimeout(timer);
      stop();
      resolve();
    });
    timer = window.setTimeout(() => {
      stop();
      resolve();
    }, ms);
  });

/** The rooms and spaces of an account, read from its own sign-in's streams. */
const readAccountView = async (
  backend: AppBackend,
  summary: AccountSummary,
  mobile: boolean
): Promise<AccountView> => {
  const { replica } = backend;
  const rooms = replica.store('rooms', {}, summary.account, summary.signIn);
  const spaces = replica.store('spaces', {}, summary.account, summary.signIn);
  replica.retain(rooms);
  replica.retain(spaces);
  try {
    await Promise.all([whenReady(rooms, VIEW_WAIT_MS), whenReady(spaces, VIEW_WAIT_MS)]);
    return {
      rooms: { get: rooms.get, all: rooms.all },
      spaces: spaces.all(),
      savedPath: (navId) => readNavToActivePath(summary.account, navId),
      mobile,
    };
  } finally {
    replica.release(rooms);
    replica.release(spaces);
  }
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
 * Several switches in a row: the last one wins, the others resolve as
 * `superseded`. A switch that fails leaves the open account where it was.
 * `replace` replaces the current history entry instead of adding one.
 *
 * Works anywhere below the router, also outside the signed-in pages (the
 * sign-in pages after Add Account).
 */
export const useSwitchAccount = () => {
  const backend = useAppBackend();
  const navigate = useNavigate();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;

  return useCallback(
    async (
      account: string,
      destination: AccountDestination,
      options?: { replace?: boolean }
    ): Promise<SwitchOutcome> => {
      latest += 1;
      const attempt = latest;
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
      }
      const view = await readAccountView(backend, summary, mobile);
      if (attempt !== latest) return { status: 'superseded' };
      const path = destinationPath(view, destination);
      if (switching) {
        setLastActivePath(account, path);
        backend.lastActive = account;
      }
      navigate(path, { replace: options?.replace });
      return { status: 'opened', account, path };
    },
    [backend, navigate, mobile]
  );
};

/** What `useSwitchAccount` returns. */
export type SwitchAccount = ReturnType<typeof useSwitchAccount>;
