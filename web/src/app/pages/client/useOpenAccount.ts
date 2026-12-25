import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type Location, useBlocker, useLocation, useNavigate } from 'react-router-dom';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { useAppBackend } from '../../components/BackendLoader';
import { clientDefaultServer, useClientConfig } from '../../hooks/useClientConfig';
import { isModalHistoryEntry } from '../../hooks/useModalHistoryClose';
import { dropRoomNavigation } from '../../hooks/useRoomNavigate';
import { useSwitchAccount } from '../../hooks/useSwitchAccount';
import {
  type EntryOwner,
  endPendingSwitch,
  getPendingSwitch,
  historyOwner,
  stampHistoryOwner,
  switchState,
  switchedOwner,
} from '../../state/accountSwitch';
import { pickActiveAccount } from '../../state/backend';
import { searchWithoutSettings } from '../../features/preferences/address';
import { deleteAfterLoginRedirectPath } from '../afterLoginRedirectPath';
import { searchWithoutAddAccount } from '../auth/addAccountPath';
import { clearSsoHistory } from '../auth/authHistory';
import { setLastActivePath } from '../lastActivePath';
import { getLoginPath, joinPathComponent } from '../pathUtils';
import { accountInstead, accountOfSignIn, lastPlaceOf, ownerOfBrowserEntry } from './accountPlace';
import { markClientEntry, retireClientHistory } from './clientHistory';

/** The account an address was opened in, once it was shown or a switch opened it. */
const ownerOf = (location: Location): EntryOwner | undefined =>
  historyOwner(location.key) ?? switchedOwner(location.state);

/** How long the browser has to go back; it says nothing where it cannot. */
const LOST_STEP_MS = 500;

/**
 * Leaves the signed-in pages after the last sign-out: back to the first of
 * them, whose loader puts the sign-in in its place.
 */
const leaveClient = (toSignIn: () => void): (() => void) => {
  retireClientHistory();
  clearSsoHistory();
  deleteAfterLoginRedirectPath();
  const steps = (window.history.state as { idx?: number } | null)?.idx ?? 0;
  if (steps <= 0) {
    toSignIn();
    return () => undefined;
  }
  const lost = window.setTimeout(toSignIn, LOST_STEP_MS);
  const stop = () => window.clearTimeout(lost);
  window.addEventListener('popstate', stop, { once: true });
  window.history.go(-steps);
  return () => {
    stop();
    window.removeEventListener('popstate', stop);
  };
};

/**
 * The account on the screen: that of the address, which every step of the
 * history keeps, or the one that was open. It changes with the address, in
 * one render. Undefined while the address is one of an account that is gone,
 * until another one's takes its place.
 */
export const useOpenAccount = (
  accounts: readonly AccountSummary[]
): { summary: AccountSummary; signIn: string | undefined } | undefined => {
  const backend = useAppBackend();
  const config = useClientConfig();
  const location = useLocation();
  const navigate = useNavigate();

  const owner = ownerOf(location);
  const ofAddress = owner && accountOfSignIn(accounts, owner);
  const [kept, setKept] = useState<EntryOwner | undefined>(() => {
    const first = ofAddress ?? pickActiveAccount(accounts, backend.lastActive);
    return first && { account: first.account, signIn: first.signIn };
  });
  const found = ofAddress ?? (kept && accountOfSignIn(accounts, kept));
  const summary = found ?? accountInstead(accounts);
  // An account that starts again names no sign-in for a moment.
  const signIn =
    summary?.signIn ?? (summary && summary.account === kept?.account ? kept.signIn : undefined);
  if (summary?.account !== kept?.account || signIn !== kept?.signIn) {
    setKept(summary && { account: summary.account, signIn });
  }
  const account = summary?.account;
  const gone = !!owner && !ofAddress;

  const latest = useRef({ navigate, summary, config });
  latest.current = { navigate, summary, config };

  useLayoutEffect(() => {
    if (account !== undefined) {
      if (gone) {
        const { navigate: go, summary: instead } = latest.current;
        if (instead) {
          go(lastPlaceOf(instead), {
            replace: true,
            state: switchState(instead.account, instead.signIn),
          });
        }
      }
      return undefined;
    }
    const server = clientDefaultServer(latest.current.config);
    return leaveClient(() => latest.current.navigate(getLoginPath(server), { replace: true }));
  }, [account, gone]);

  useLayoutEffect(() => {
    if (account === undefined || gone) return;
    markClientEntry();
    stampHistoryOwner(location.key, { account, signIn });
    // Asked by whatever switches or signs in next.
    backend.lastActive = account;
    const pending = getPendingSwitch();
    if (pending && pending.fromKey !== location.key) {
      endPendingSwitch(pending.seq, pending.account === account);
    }
  }, [backend, account, signIn, gone, location.key]);

  // The backend serves first the account that is in front of the person.
  useEffect(() => {
    if (account === undefined) return undefined;
    const tell = () => {
      if (!document.hidden && document.hasFocus()) backend.client.showAccount(account);
    };
    tell();
    window.addEventListener('focus', tell);
    document.addEventListener('visibilitychange', tell);
    return () => {
      window.removeEventListener('focus', tell);
      document.removeEventListener('visibilitychange', tell);
    };
  }, [backend, account]);

  // A room still looked up for the account before opens nothing in this one.
  useLayoutEffect(() => dropRoomNavigation, [account]);

  return gone || !summary ? undefined : { summary, signIn };
};

/** Keeps the account and the address as those to open next time, while its client shows. */
export const useKeptPlace = (account: string, signIn: string | undefined, shown: boolean) => {
  const { client } = useAppBackend();
  const { pathname, search, hash } = useLocation();
  // Add Account and the settings lie over the place.
  const under = searchWithoutSettings(searchWithoutAddAccount(search));
  const path = joinPathComponent({ pathname, search: under, hash });

  useEffect(() => {
    if (!shown) return;
    client.request('accounts.setActive', { account }).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('could not keep which account is open', error);
    });
  }, [client, account, shown]);

  useEffect(() => {
    if (shown) setLastActivePath(account, path, signIn);
  }, [account, signIn, path, shown]);
};

/**
 * Back and Forward to a step of another account wait until that one can be
 * shown, and then change both. The page takes no input meanwhile, since the
 * browser is on its way already. `open` is the account on the screen.
 */
export const useStepsBetweenAccounts = (open: string | undefined) => {
  const backend = useAppBackend();
  const switchAccount = useSwitchAccount();
  const page = useRef<HTMLDivElement>(null);
  const target = useRef<EntryOwner>(undefined);

  const blocker = useBlocker(({ historyAction, currentLocation, nextLocation }) => {
    if (historyAction !== 'POP' || nextLocation.key === currentLocation.key) return false;
    if (isModalHistoryEntry(window.history.state)) return false;
    const owner = ownerOfBrowserEntry();
    if (!owner || owner.account === open) return false;
    // One that is gone leads elsewhere by itself.
    const summary = accountOfSignIn(backend.accounts.all(), owner);
    if (!summary) return false;
    target.current = { account: summary.account, signIn: summary.signIn };
    if (page.current) page.current.inert = true;
    return true;
  });

  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    const { current: owner } = target;
    if (blocker.state !== 'blocked' || !owner) return;
    const stay = () => {
      if (latest.current === blocker) blocker.reset();
    };
    switchAccount(
      owner.account,
      { kind: 'path', path: joinPathComponent(blocker.location) },
      { history: { signIn: owner.signIn, proceed: blocker.proceed } }
    ).then((outcome) => {
      if (outcome.status !== 'opened') stay();
    }, stay);
  }, [blocker, switchAccount]);

  const { key } = useLocation();
  useLayoutEffect(() => {
    if (page.current) page.current.inert = blocker.state !== 'unblocked';
  }, [blocker.state, key]);

  return page;
};
