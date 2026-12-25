import React, { ReactNode, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useStreamItems, useStreamStatus } from '../../../backend/hooks';
import { FeatureErrorBoundary } from '../../components/error-boundary';
import { IncomingCalls } from '../../features/call/IncomingCalls';
import { DeviceVerification } from '../../features/verification/DeviceVerification';
import { useNotificationTaps } from '../../hooks/useNotificationTaps';
import { useSwitchAccount, useWarmAccounts } from '../../hooks/useSwitchAccount';
import { AddAccount } from '../auth/AddAccount';
import { joinPathComponent } from '../pathUtils';
import { AccountNotifications } from './AccountNotifications';
import { AccountRecovery } from './AccountRecovery';
import { ClientSession } from './ClientSession';
import { UnreadMark } from './UnreadMark';
import { useOpenAccount, useStepsBetweenAccounts } from './useOpenAccount';

/** Says on the page's root which account shows at which address, for the suites. */
const useShownForSuites = (account: string | undefined) => {
  const path = joinPathComponent(useLocation());
  React.useLayoutEffect(() => {
    const { dataset } = document.documentElement;
    if (account === undefined) return undefined;
    dataset.account = account;
    dataset.path = path;
    return () => {
      delete dataset.account;
      delete dataset.path;
    };
  }, [account, path]);

  const switchAccount = useSwitchAccount();
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    Object.assign(window, { diracSwitchAccount: switchAccount });
  }, [switchAccount]);
};

function NotificationTaps({ shown }: { shown: string | undefined }) {
  const known = useStreamStatus('accounts', {}, undefined) !== 'loading';
  useNotificationTaps(known, shown);
  return null;
}

/**
 * The signed-in app: the client of the account that is open, and what
 * concerns every account on this device whichever is.
 */
export function ClientRoot({ children }: { children: ReactNode }) {
  const accounts = useStreamItems('accounts', {}, undefined);
  const open = useOpenAccount(accounts);
  const shown = open?.summary.account;
  const page = useStepsBetweenAccounts(shown);
  useWarmAccounts(accounts, shown);
  useShownForSuites(shown);

  return (
    <>
      <div ref={page} style={{ display: 'contents' }}>
        {open && (
          <ClientSession key={`${open.summary.slot} ${open.signIn ?? ''}`} {...open}>
            {children}
          </ClientSession>
        )}
      </div>
      <AccountRecovery accounts={accounts} />
      <AddAccount />
      <FeatureErrorBoundary label="Verification">
        <DeviceVerification accounts={accounts} shown={shown} />
      </FeatureErrorBoundary>
      <FeatureErrorBoundary label="Notifications">
        <NotificationTaps shown={shown} />
        <AccountNotifications accounts={accounts} shown={shown} />
      </FeatureErrorBoundary>
      <FeatureErrorBoundary label="Incoming calls">
        <IncomingCalls accounts={accounts} shown={shown} />
      </FeatureErrorBoundary>
      <FeatureErrorBoundary label="Unread mark">
        <UnreadMark accounts={accounts} shown={shown} />
      </FeatureErrorBoundary>
    </>
  );
}
