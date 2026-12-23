import { useMemo } from 'react';
import { useAccount, useStreamItems } from '../../../backend/hooks';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { loggedInAccounts } from '../../state/backend';

/** The accounts on this device, in the rail's order. */
export const useSettingsAccounts = (): AccountSummary[] => {
  const accounts = useStreamItems('accounts', {}, undefined);
  return useMemo(
    () => [...loggedInAccounts(accounts)].sort((a, b) => a.order - b.order),
    [accounts]
  );
};

/**
 * The account whose settings show: the one asked for while it is on this
 * device, or else the one open in the app.
 */
export const useSettingsAccount = (
  accounts: AccountSummary[],
  asked: string | undefined
): AccountSummary | undefined => {
  const open = useAccount();
  return (
    accounts.find((one) => one.account === asked) ??
    accounts.find((one) => one.account === open) ??
    accounts[0]
  );
};
