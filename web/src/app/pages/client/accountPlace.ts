import type { Location } from 'react-router-dom';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { type EntryOwner, switchedOwner } from '../../state/accountSwitch';
import {
  type AppBackend,
  isLoggedIn,
  loggedInAccounts,
  showableAccount,
} from '../../state/backend';
import { getLastActivePath } from '../lastActivePath';
import { getHomePath } from '../pathUtils';
import { isStaleClientEntry } from './clientHistory';

/**
 * The account on this device that a sign-in belongs to: itself, or the one
 * that took it up again. A new sign-in of the same person is another one.
 */
export const accountOfSignIn = (
  accounts: readonly AccountSummary[],
  { account, signIn }: EntryOwner
): AccountSummary | undefined =>
  accounts.find(
    (one) =>
      one.account === account &&
      isLoggedIn(one) &&
      (signIn === undefined ||
        one.signIn === undefined ||
        one.signIn === signIn ||
        one.replacedSignIns?.includes(signIn))
  );

/** Where the account was last, else its Home. */
export const lastPlaceOf = ({ account, signIn }: Pick<AccountSummary, 'account' | 'signIn'>) =>
  getLastActivePath(account, signIn) ?? getHomePath();

/** The account that comes onto the screen once the one there is gone. */
export const accountInstead = (accounts: readonly AccountSummary[]): AccountSummary | undefined => {
  const left = loggedInAccounts(accounts);
  return left.find(showableAccount) ?? left[0];
};

/** The account the browser's current history entry was shown in. */
export const ownerOfBrowserEntry = (): EntryOwner | undefined => {
  const state = window.history.state as { usr?: unknown } | null;
  return switchedOwner(state) ?? switchedOwner(state?.usr);
};

/** Whether the browser is on the entry of the address already: at the start, by Back or Forward. */
export const isBrowserEntry = ({ key }: Location): boolean =>
  ((window.history.state as { key?: string } | null)?.key ?? 'default') === key;

/**
 * Where a step of the history leads whose account or sign-in is over: Home
 * for one of before the last sign-in, else where the open account was last.
 * Undefined for one that can be shown.
 */
export const placeOfDeadEntry = ({ accounts, lastActive }: AppBackend): string | undefined => {
  if (isStaleClientEntry()) return getHomePath();
  const owner = ownerOfBrowserEntry();
  if (!owner || accountOfSignIn(accounts.all(), owner)) return undefined;
  const open = accounts.all().find((one) => one.account === lastActive && isLoggedIn(one));
  const instead = open ?? accountInstead(accounts.all());
  return instead && lastPlaceOf(instead);
};
