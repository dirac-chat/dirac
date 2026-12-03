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
  useMemo,
  useRef,
  useState,
} from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ListShownContext } from '../../hooks/useListShown';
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
  useCommand,
  useStreamItem,
  useStreamItems,
  useStreamSize,
  useStreamStatus,
  useStreamValue,
} from '../../../backend/hooks';
import { pickActiveAccount } from '../../state/backend';
import { removeAccount } from '../../utils/accountRemoval';
import { forgetAccountMessages, openMessageCache } from '../../plugins/message-cache';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { MediaClientProvider } from '../../hooks/useMediaClient';
import { getHomePath, getLoginPath } from '../pathUtils';
import { getLastActivePath } from '../lastActivePath';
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

  const handleToggle: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => {
      if (currentState) return undefined;
      return cords;
    });
  };

  return (
    <IconButton
      style={{
        position: 'absolute',
        top: `calc(env(safe-area-inset-top, 0px) + ${config.space.S100})`,
        right: config.space.S100,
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

/**
 * Tells the backend a room list is on screen, once per account, after a
 * list has painted a room (`useListShown`): not merely once the backend
 * reported the list loaded, which a page that shows no list (the inbox, the
 * settings) would say as well. Until a page says so, the backend keeps what
 * competes with the first list waiting: reading the stores for the unread
 * counts, readying rooms, fetching history.
 */
function useListShownNotice(): () => void {
  const command = useCommand();
  // Another account's client remounts this: it says so again.
  const said = useRef(false);
  const pending = useRef<() => void>(undefined);
  useEffect(
    () => () => {
      pending.current?.();
    },
    []
  );
  return useCallback(() => {
    if (said.current) return;
    said.current = true;
    // After the next paint: the frame that shows the row, then a task.
    let timer: number | undefined;
    const frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        pending.current = undefined;
        command('rooms.listShown', {}).catch((error) => {
          console.warn('[ClientRoot] Could not say the room list is shown:', error);
        });
      }, 0);
    });
    pending.current = () => {
      window.cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [command]);
}

function ClientSession({ children }: { children: ReactNode }) {
  const account = useAccount();
  const listShown = useListShownNotice();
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
  const slot = useStreamItem('accounts', {}, undefined, account)?.slot;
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

  if (loading || !mediaClient) {
    return (
      <>
        <ClientRootOptions />
        <ClientRootLoading />
      </>
    );
  }
  return (
    <MediaClientProvider value={mediaClient}>
      <ListShownContext.Provider value={listShown}>
        <SyncStatus />
        {children}
      </ListShownContext.Provider>
    </MediaClientProvider>
  );
}

type ClientRootProps = {
  children: ReactNode;
};
/**
 * Picks the account the client shows and waits until it has something to
 * show. With no account left it sends the user to the login page.
 */
export function ClientRoot({ children }: ClientRootProps) {
  const backend = useAppBackend();
  const accounts = useStreamItems('accounts', {}, undefined);
  const active = pickActiveAccount(accounts, backend.lastActive);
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

  const account = active?.account;
  const { key: locationKey } = useLocation();
  const [accountRoute, setAccountRoute] = useState<{ account?: string; previousKey?: string }>({
    account,
  });

  // On an account change, wait for the router to replace the old address
  // before the new account's section can save it. A fresh mount uses its URL.
  if (accountRoute.account !== account) {
    setAccountRoute({
      account,
      previousKey: accountRoute.account && account ? locationKey : undefined,
    });
  } else if (account && accountRoute.previousKey !== undefined) {
    if (accountRoute.previousKey === locationKey) {
      return <Navigate to={getLastActivePath(account) ?? getHomePath()} replace />;
    }
    setAccountRoute({ account });
  }

  if (!active) return <Navigate to={getLoginPath()} replace />;
  if (active.attention === 'teardownUnfinished') {
    return <TeardownUnfinished summary={active} />;
  }
  if (active.phase === 'failed' || active.attention === 'loggedOut') {
    return <SessionEnded summary={active} />;
  }
  return (
    <AccountProvider key={active.account} account={active.account}>
      <ClientSession>{children}</ClientSession>
    </AccountProvider>
  );
}
