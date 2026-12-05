import {
  Box,
  Button,
  config,
  Dialog,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  RectCords,
  Spinner,
  Text,
} from 'folds';
import { FocusTrap } from 'focus-trap-react';
import React, {
  MouseEventHandler,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { cancelPendingNavigation } from '../../hooks/useRoomNavigate';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { SplashScreen } from '../../components/splash-screen';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { stopPropagation } from '../../utils/keyboard';
import { SyncStatus } from './SyncStatus';
import { PopOut } from '../../components/popout';
import { useAppBackend } from '../../components/BackendLoader';
import {
  AccountProvider,
  useAccount,
  useStreamItem,
  useStreamItems,
  useStreamSize,
  useStreamStatus,
  useStreamValue,
  useReplica,
} from '../../../backend/hooks';
import { pickActiveAccount } from '../../state/backend';
import { removeAccount } from '../../utils/accountRemoval';
import { clearCacheAndReload } from '../../utils/clearCache';
import { forgetAccountMessages, openMessageCache } from '../../plugins/message-cache';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { MediaClientProvider } from '../../hooks/useMediaClient';
import {
  getHomePath,
  getInboxInvitesPath,
  getInboxNotificationsPath,
  getLoginPath,
} from '../pathUtils';
import { getLastActivePath } from '../lastActivePath';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import {
  onShellNotificationClick,
  setShellNotificationsEnabled,
  shellNotifications,
  type ShellNotificationClick,
} from '../../utils/desktop';
import { deleteAfterLoginRedirectPath } from '../afterLoginRedirectPath';
import { clearSsoHistory } from '../auth/authHistory';
import { isModalHistoryEntry } from '../../hooks/useModalHistoryClose';
import { isStaleClientEntry, markClientEntry, retireClientHistory } from './clientHistory';
import { AccountSummary } from '../../../backend/protocol.gen';

function ClientRootLoading() {
  return (
    <SplashScreen>
      <Box direction="Column" grow="Yes" alignItems="Center" justifyContent="Center" gap="400">
        <Spinner variant="Secondary" size="600" />
        <Text>Heating up</Text>
      </Box>
    </SplashScreen>
  );
}

function ClientRootOptions() {
  const backend = useAppBackend();
  const account = useAccount();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [clearError, setClearError] = useState<string>();
  const clearCache = () => {
    setMenuAnchor(undefined);
    setClearError(undefined);
    clearCacheAndReload(backend.client, account).catch((error: unknown) =>
      setClearError(error instanceof Error ? error.message : String(error))
    );
  };

  const handleToggle: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => {
      if (currentState) return undefined;
      return cords;
    });
  };

  return (
    <>
      {clearError && (
        <Box
          style={{
            position: 'absolute',
            bottom: `calc(var(--safe-area-bottom) + ${config.space.S700})`,
            left: 0,
            right: 0,
            padding: config.space.S400,
          }}
          justifyContent="Center"
        >
          <Text size="T300" data-testid="clear-cache-error">
            {`Could not clear the cache: ${clearError}`}
          </Text>
        </Box>
      )}
      <IconButton
        style={{
          position: 'absolute',
          top: `calc(var(--safe-area-top) + ${config.space.S100})`,
          right: `calc(var(--safe-area-right) + ${config.space.S100})`,
        }}
        variant="Background"
        fill="None"
        onClick={handleToggle}
        aria-label="Options"
      >
        <Icon size="200" src={Icons.VerticalDots} />
        <PopOut
          anchor={menuAnchor}
          position="Bottom"
          align="End"
          offset={6}
          content={
            <FocusTrap
              focusTrapOptions={{
                initialFocus: false,
                returnFocusOnDeactivate: false,
                onDeactivate: () => setMenuAnchor(undefined),
                clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
                allowOutsideClick: drawerAwareAllowOutsideClick,
                isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                escapeDeactivates: stopPropagation,
              }}
            >
              <Menu>
                <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                  <MenuItem onClick={clearCache} size="300" radii="300">
                    <Text as="span" size="T300" truncate>
                      Clear Cache and Reload
                    </Text>
                  </MenuItem>
                  <MenuItem
                    onClick={() => removeAccount(backend, account)}
                    size="300"
                    radii="300"
                    variant="Critical"
                    fill="None"
                  >
                    <Text as="span" size="T300" truncate>
                      Logout
                    </Text>
                  </MenuItem>
                </Box>
              </Menu>
            </FocusTrap>
          }
        />
      </IconButton>
    </>
  );
}

/**
 * Shown when clearing the cache stopped past the point where it could be
 * undone, and the account could not start again. Its session, keys and
 * unsent messages are kept: trying again finishes the clear.
 */
function ClearUnfinished({ summary }: { summary: AccountSummary }) {
  const backend = useAppBackend();
  const [state, retry] = useAsyncCallback<void, Error, []>(
    useCallback(
      () => clearCacheAndReload(backend.client, summary.account),
      [backend, summary.account]
    )
  );

  return (
    <SplashScreen>
      <Box direction="Column" grow="Yes" alignItems="Center" justifyContent="Center" gap="400">
        <Dialog>
          <Box
            direction="Column"
            gap="400"
            style={{ padding: config.space.S400 }}
            data-testid="clear-unfinished"
          >
            <Text>
              {`Clearing the cache of ${
                summary.userId ?? 'this account'
              } did not finish. Its session, keys and unsent messages are kept. Try again to finish it.`}
            </Text>
            {state.status === AsyncStatus.Error && (
              <Text size="T300">{`It could not be finished: ${state.error.message}`}</Text>
            )}
            <Button
              variant="Primary"
              onClick={retry}
              disabled={state.status === AsyncStatus.Loading}
              before={
                state.status === AsyncStatus.Loading && (
                  <Spinner variant="Primary" fill="Solid" size="200" />
                )
              }
            >
              <Text as="span" size="B400">
                Try Again
              </Text>
            </Button>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

/** Shown when signing out or removing an account stopped part way. */
function TeardownUnfinished({ summary }: { summary: AccountSummary }) {
  const backend = useAppBackend();
  const [state, remove] = useAsyncCallback<void, Error, []>(
    useCallback(() => removeAccount(backend, summary.account), [backend, summary.account])
  );

  return (
    <SplashScreen>
      <Box direction="Column" grow="Yes" alignItems="Center" justifyContent="Center" gap="400">
        <Dialog>
          <Box
            direction="Column"
            gap="400"
            style={{ padding: config.space.S400 }}
            data-testid="teardown-unfinished"
          >
            <Text>
              {`${
                summary.userId ?? 'This account'
              } is signed out, but Dirac could not delete everything it stored for it on this device. Try again to finish removing it.`}
            </Text>
            {state.status === AsyncStatus.Error && (
              <Text size="T300">{`It could not be finished: ${state.error.message}`}</Text>
            )}
            <Button
              variant="Primary"
              onClick={remove}
              disabled={state.status === AsyncStatus.Loading}
              before={
                state.status === AsyncStatus.Loading && (
                  <Spinner variant="Primary" fill="Solid" size="200" />
                )
              }
            >
              <Text as="span" size="B400">
                Try Again
              </Text>
            </Button>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

/** Shown when a stored session cannot be used any more. */
function SessionEnded({ summary }: { summary: AccountSummary }) {
  const backend = useAppBackend();
  const [state, remove] = useAsyncCallback(
    useCallback(() => removeAccount(backend, summary.account), [backend, summary.account])
  );

  return (
    <SplashScreen>
      <Box direction="Column" grow="Yes" alignItems="Center" justifyContent="Center" gap="400">
        <Dialog>
          <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
            <Text>
              {`The session of ${
                summary.userId ?? 'this account'
              } has ended. Log in again to continue.`}
            </Text>
            {state.status === AsyncStatus.Error && (
              <Text size="T300">Failed to remove the old session. Try again.</Text>
            )}
            <Button
              variant="Primary"
              onClick={remove}
              disabled={state.status === AsyncStatus.Loading}
            >
              <Text as="span" size="B400">
                Log in again
              </Text>
            </Button>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

function ClientSession({ children }: { children: ReactNode }) {
  const account = useAccount();
  // Another account's client remounts this, at the same address or not.
  useEffect(() => cancelPendingNavigation, []);
  // The text of deleted messages is kept again after the last account signed
  // out on this page. An account that is being removed stays so: only a new
  // session of it takes that back (`accountSignedIn`).
  useEffect(() => {
    openMessageCache();
  }, [account]);
  const session = useStreamValue('session', {}, account);
  const homeserver = session?.homeserver;
  // Names the account in the addresses of files that are not uploaded yet,
  // which only its own worker can answer.
  const summary = useStreamItem('accounts', {}, undefined, account);
  const slot = summary?.slot;
  // The account starts again once it ran (its cache is cleared, from this
  // page or another): the splash covers what this page has open until it is
  // back, and nothing below unmounts, so drafts, staged files and the
  // outbox's messages stay; the streams open again on their own.
  const phase = summary?.phase;
  // Its streams ended for good when it stopped: they open again once it runs.
  const replica = useReplica();
  const wasStopped = useRef(false);
  useEffect(() => {
    if (phase !== 'ready') {
      wasStopped.current = true;
      return;
    }
    if (!wasStopped.current) return;
    wasStopped.current = false;
    replica.reopen(account);
  }, [phase, replica, account]);
  const mediaClient = useMemo(
    () => (homeserver && slot ? makeMediaClient(homeserver, account, slot) : undefined),
    [homeserver, account, slot]
  );
  // Opened here and kept for as long as the client is mounted, so every room
  // list below reads a replica that is already there.
  const roomsStatus = useStreamStatus('rooms', {}, account);
  const roomCount = useStreamSize('rooms', {}, account);

  // A room list from an earlier run is shown at once. On a first login there
  // is nothing to show until the first sync response has been applied.
  const loading =
    !session || roomsStatus !== 'ready' || (!session.roomListLoaded && roomCount === 0);
  // Once shown, the client stays mounted while the account starts again.
  const [ran, setRan] = useState(false);
  if (!ran && phase === 'ready' && !loading && mediaClient) setRan(true);

  if (!ran || !mediaClient) {
    return (
      <>
        <ClientRootOptions />
        <ClientRootLoading />
      </>
    );
  }
  return (
    <MediaClientProvider value={mediaClient}>
      <SyncStatus />
      {children}
      {(loading || phase !== 'ready') && (
        <Box
          style={{ position: 'fixed', inset: 0, zIndex: 1000 }}
          direction="Column"
          data-testid="client-restarting"
        >
          <ClientRootLoading />
        </Box>
      )}
    </MediaClientProvider>
  );
}

function reportNotificationError(error: unknown) {
  // eslint-disable-next-line no-console
  console.error('could not use a system notification:', error);
}

function useShellNotifications(active: AccountSummary | undefined) {
  const backend = useAppBackend();
  const [enabled] = useSetting(settingsAtom, 'showNotifications');
  const [clicked, setClicked] = useState<ShellNotificationClick>();
  const account = active?.account;

  useEffect(() => {
    if (!shellNotifications()) return;
    setShellNotificationsEnabled(enabled).catch(reportNotificationError);
  }, [enabled]);

  useEffect(() => {
    if (!shellNotifications()) return undefined;
    let latest = 0;
    const unlisten = onShellNotificationClick((click) => {
      latest += 1;
      const attempt = latest;
      const select =
        account === click.account
          ? Promise.resolve()
          : backend.client.request('accounts.setActive', { account: click.account });
      select.then(() => {
        if (attempt !== latest) return;
        backend.lastActive = click.account;
        setClicked(click);
      }, reportNotificationError);
    });
    return () => {
      latest += 1;
      unlisten();
    };
  }, [account, backend]);

  return [clicked, setClicked] as const;
}

type ClientRootProps = {
  children: ReactNode;
};
/** Retires the signed-in routes and replaces the first reachable page with login. */
function LeaveForLogin() {
  const navigate = useNavigate();
  useLayoutEffect(() => {
    retireClientHistory();
    deleteAfterLoginRedirectPath();
    clearSsoHistory();
  }, []);
  useEffect(() => {
    let leaving = false;
    const fallback = () => navigate(getLoginPath(), { replace: true });
    const leave = () => {
      if (leaving) return;
      leaving = true;
      const { idx } = (window.history.state ?? {}) as { idx?: unknown };
      if (typeof idx === 'number' && idx > 0 && idx < window.history.length) {
        window.history.go(-idx);
      } else {
        fallback();
      }
    };
    // A settings drawer may be consuming its own entry on unmount.
    const onPop = () => {
      if (!leaving) leave();
    };
    window.addEventListener('popstate', onPop);
    if (!isModalHistoryEntry(window.history.state)) leave();
    // Older entries can have been evicted even with a plausible index.
    // The login screen must still open if Back goes nowhere.
    const timeout = window.setTimeout(fallback, 500);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.clearTimeout(timeout);
    };
  }, [navigate]);
  return <ClientRootLoading />;
}

/**
 * Picks the account the client shows and waits until it has something to
 * show. With no account left it sends the user to the login page.
 */
export function ClientRoot({ children }: ClientRootProps) {
  const backend = useAppBackend();
  const accounts = useStreamItems('accounts', {}, undefined);
  const active = pickActiveAccount(accounts, backend.lastActive);
  const [clicked, setClicked] = useShellNotifications(active);
  const navigate = useNavigate();
  // A session ended elsewhere, as when a lost device is signed out from
  // another one: the texts of deleted messages it kept go at once, not when
  // someone gets to "Log in again".
  useEffect(() => {
    accounts
      .filter((summary) => summary.attention === 'loggedOut')
      .forEach((summary) => forgetAccountMessages(summary.account));
  }, [accounts]);
  // An account removed in another tab leaves this tab's list: what this tab
  // kept for it goes too.
  const accountsStatus = useStreamStatus('accounts', {}, undefined);
  const listed = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (accountsStatus !== 'ready') return;
    const now = new Set(accounts.map((summary) => summary.account));
    listed.current.forEach((account) => {
      if (!now.has(account)) forgetAccountMessages(account);
    });
    listed.current = now;
  }, [accounts, accountsStatus]);

  const { key: locationKey } = useLocation();
  const stale = isStaleClientEntry();
  useLayoutEffect(() => {
    if (active && !stale) markClientEntry();
  }, [active, locationKey, stale]);

  const account = active?.account;
  const [accountRoute, setAccountRoute] = useState<{ account?: string; previousKey?: string }>({
    account,
  });
  const activeClick = clicked?.account === account ? clicked : undefined;
  const notificationPath =
    activeClick &&
    (activeClick.opens === 'invites' ? getInboxInvitesPath() : getInboxNotificationsPath());
  useEffect(() => {
    // An account switch uses the notification in its route replacement.
    if (accountRoute.previousKey !== undefined || !notificationPath) return;
    navigate(notificationPath);
    setClicked(undefined);
  }, [accountRoute.previousKey, navigate, notificationPath, setClicked]);

  // On an account change, wait for the router to replace the old address
  // before the new account's section can save it. A fresh mount uses its URL.
  if (accountRoute.account !== account) {
    setAccountRoute({
      account,
      previousKey: accountRoute.account && account ? locationKey : undefined,
    });
  } else if (account && accountRoute.previousKey !== undefined) {
    if (accountRoute.previousKey === locationKey) {
      return (
        <Navigate to={notificationPath ?? getLastActivePath(account) ?? getHomePath()} replace />
      );
    }
    if (notificationPath) setClicked(undefined);
    setAccountRoute({ account });
  }

  if (!active) return <LeaveForLogin />;
  if (active.attention === 'teardownUnfinished') {
    return <TeardownUnfinished summary={active} />;
  }
  if (active.attention === 'clearUnfinished') {
    return <ClearUnfinished summary={active} />;
  }
  if (active.phase === 'failed' || active.attention === 'loggedOut') {
    return <SessionEnded summary={active} />;
  }
  if (stale) return <Navigate replace to={getHomePath()} />;
  return (
    <AccountProvider key={active.account} account={active.account}>
      <ClientSession>{children}</ClientSession>
    </AccountProvider>
  );
}
