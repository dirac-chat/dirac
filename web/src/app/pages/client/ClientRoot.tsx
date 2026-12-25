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
  Overlay,
  OverlayBackdrop,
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
  useSyncExternalStore,
} from 'react';
import { Navigate, useBlocker, useLocation, useNavigate } from 'react-router-dom';
import { notifier, notifiesHere } from '../../host/ways';
import { OverlayCenter } from '../../components/OverlayCenter';
import { DialogTrap } from '../../components/DialogTrap';
import { cancelPendingNavigation } from '../../hooks/useRoomNavigate';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { SplashLoading, SplashScreen } from '../../components/splash-screen';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useListsKnown } from '../../hooks/useListsKnown';
import { stopPropagation } from '../../utils/keyboard';
import { sessionEndedReason } from '../../utils/sessionEndedReason';
import { DroppedSendNotice, SyncStatus } from './SyncStatus';
import { PopOut } from '../../components/popout';
import { BelowTopBanner } from '../../components/TopBanner';
import { IncomingCalls } from '../../features/call/IncomingCalls';
import { useAppBackend } from '../../components/BackendLoader';
import {
  AccountProvider,
  useAccount,
  useSignIn,
  useStreamItem,
  useStreamItems,
  useStreamSize,
  useStreamError,
  useStreamStatus,
  useStreamValue,
  useReplica,
} from '../../../backend/hooks';
import { LogoutDialog } from '../../components/LogoutDialog';
import {
  AppBackend,
  accountOpening,
  pickActiveAccount,
  showableAccount,
} from '../../state/backend';
import {
  EntryOwner,
  endPendingSwitch,
  getAccountRecovery,
  getPendingSwitch,
  historyOwner,
  setAccountRecovery,
  stampHistoryOwner,
  subscribeAccountRecovery,
  subscribePendingSwitch,
  switchedOwner,
} from '../../state/accountSwitch';
import {
  roomsOnHand,
  showsAtOnce,
  useSwitchAccount,
  useWarmAccounts,
} from '../../hooks/useSwitchAccount';
import { notifiedPlace } from '../../state/notificationTap';
import { removeAccount } from '../../utils/accountRemoval';
import {
  DeletionNotKnown,
  RemoveFailedText,
  SessionSince,
  unresolvedDeletion,
} from '../../features/preferences/account/DeletionNotKnown';
import { clearCacheAndReload } from '../../utils/clearCache';
import { listenForChatLogCopies } from '../../utils/copyChatLog';
import { forgetAccountMessages, openMessageCache } from '../../plugins/message-cache';
import { makeMediaClient } from '../../utils/media/mediaClient';
import { MediaClientProvider } from '../../hooks/useMediaClient';
import { getHomePath, getLoginPath } from '../pathUtils';
import { getLastActivePath } from '../lastActivePath';
import { useQuietHere } from '../../state/hooks/notifiesHere';
import { useFirstViewWaits, useSetting, useTimeZone } from '../../state/preferences';
import { onShellNotificationClick, setShellNotificationSettings } from '../../utils/desktop';
import { deleteAfterLoginRedirectPath } from '../afterLoginRedirectPath';
import { clearSsoHistory } from '../auth/authHistory';
import { isModalHistoryEntry } from '../../hooks/useModalHistoryClose';
import { isStaleClientEntry, markClientEntry, retireClientHistory } from './clientHistory';
import { AccountSummary } from '../../../backend/protocol.gen';
import { ReadFailureToasts } from '../../features/room/NoticeToasts';
import { SettingsNews } from '../../features/preferences/SettingsNews';
import { MessageKeysProvider } from '../../features/recovery/MessageKeysProvider';
import { useOpenVerification } from '../../hooks/useOpenVerification';
import { useNotificationTaps } from '../../hooks/useNotificationTaps';
import { DeviceVerification } from '../../features/verification/DeviceVerification';
import { AccountNotifications } from './ClientNonUIFeatures';
import { FeatureErrorBoundary } from '../../components/error-boundary';
import {
  getAddAccountPath,
  getAddAccountViewPath,
  getRecoveryLoginPath,
} from '../auth/addAccountPath';
import { setOverlayBackHandler } from './androidBack';
import { getMxIdLocalPart } from '../../utils/matrix';

function ClientRootOptions() {
  const backend = useAppBackend();
  const account = useAccount();
  const signIn = useSignIn();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  // While a deletion of this sign-in is unresolved, logging out asks first,
  // and says so.
  const deletion = useStreamItems('accounts', {}, undefined).find(
    (one) => one.account === account && one.signIn === signIn
  )?.deletion;
  const told = unresolvedDeletion(deletion);
  const [logoutState, logout] = useAsyncCallback<void, Error, []>(
    useCallback(
      () => removeAccount(backend, account, { signIn, deletionAcknowledged: told }),
      [backend, account, signIn, told]
    )
  );
  const [asking, setAsking] = useState(false);
  const [clearError, setClearError] = useState<string>();
  const clearCache = () => {
    setMenuAnchor(undefined);
    setClearError(undefined);
    clearCacheAndReload(backend.client, account, undefined, signIn).catch((error: unknown) =>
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
                    onClick={() => {
                      setMenuAnchor(undefined);
                      if (unresolvedDeletion(deletion)) setAsking(true);
                      else logout().catch(() => undefined);
                    }}
                    disabled={logoutState.status === AsyncStatus.Loading}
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
        {asking && (
          <Overlay open backdrop={<OverlayBackdrop />}>
            <OverlayCenter>
              <DialogTrap requestClose={() => setAsking(false)}>
                <LogoutDialog handleClose={() => setAsking(false)} />
              </DialogTrap>
            </OverlayCenter>
          </Overlay>
        )}
        {logoutState.status === AsyncStatus.Error && (
          <Text
            size="T300"
            data-testid="sign-out-failed"
            style={{ position: 'absolute', top: '100%', right: 0, whiteSpace: 'nowrap' }}
          >
            {`Still signed in: signing out failed. ${logoutState.error.message}`}
          </Text>
        )}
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
      () => clearCacheAndReload(backend.client, summary.account, undefined, summary.signIn),
      [backend, summary.account, summary.signIn]
    )
  );

  return (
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
  );
}

/**
 * Shown while an account's sign-out deletes what this device stored for it,
 * and when that stopped part way: then finishing it is the way on. Every
 * view shows it, from the moment the sign-out is recorded.
 */
function SigningOut({ summary }: { summary: AccountSummary }) {
  const backend = useAppBackend();
  // The homeserver confirmed it deleted the account: the backend removes it
  // by itself, never with a logout. Only a removal that stopped is the
  // user's to finish: one recorded already through `accounts.remove`, one
  // that could not be recorded through `account.finishDeletion`.
  const deleted = summary.cleaning?.deleted ?? summary.deletion === 'confirmed';
  const recorded = summary.cleaning !== undefined;
  // Whether its homeserver deleted it is not known: said, and finishing
  // says the user was told.
  const notKnown = !deleted && unresolvedDeletion(summary.deletion);
  const [state, finish] = useAsyncCallback<void, Error, []>(
    useCallback(async () => {
      if (!deleted) {
        await removeAccount(backend, summary.account, {
          signIn: summary.signIn,
          deletionAcknowledged: notKnown,
        });
      } else if (recorded) {
        await backend.client.request('accounts.remove', {
          account: `pending:${summary.slot}`,
          reason: 'user',
          signIn: summary.signIn,
        });
      } else {
        const answer = await backend.client.request('account.finishDeletion', {}, summary.account);
        if (answer.t === 'closed' && !answer.recorded) {
          throw new Error(answer.error ?? 'its removal could not be recorded');
        }
      }
    }, [backend, summary.account, summary.signIn, summary.slot, deleted, recorded, notKnown])
  );
  const who = summary.userId ?? 'this account';
  // Without the record of its cleanup (an older backend), it stopped.
  const running = summary.cleaning?.running ?? false;
  const busy = running || state.status === AsyncStatus.Loading;

  if (deleted) {
    return (
      <Box
        direction="Column"
        gap="400"
        style={{ padding: config.space.S400 }}
        data-testid="teardown-unfinished"
        data-deleted
      >
        {running ? (
          <Box gap="300" alignItems="Center">
            <Spinner variant="Secondary" size="200" />
            <Text>{`Your homeserver deleted ${who}. Removing it from this device…`}</Text>
          </Box>
        ) : (
          <>
            <RemoveFailedText
              who={who}
              error={state.status === AsyncStatus.Error ? state.error : undefined}
              unrecorded={!recorded}
            />
            <Button
              variant="Primary"
              onClick={() => finish().catch(() => undefined)}
              disabled={busy}
              before={busy && <Spinner variant="Primary" fill="Solid" size="200" />}
            >
              <Text as="span" size="B400">
                Try Again
              </Text>
            </Button>
          </>
        )}
      </Box>
    );
  }

  return (
    <Box
      direction="Column"
      gap="400"
      style={{ padding: config.space.S400 }}
      data-testid="teardown-unfinished"
      data-deletion={summary.deletion}
    >
      <Text>
        {running && `Signing out ${who}…`}
        {!running && `Couldn't finish signing out ${who}: data is still on this device.`}
      </Text>
      {notKnown && (
        <DeletionNotKnown who={who} page={summary.deletion === 'onProviderPage'} since="ended" />
      )}
      {state.status === AsyncStatus.Error && (
        <Text size="T300">{`It could not be finished: ${state.error.message}`}</Text>
      )}
      <Button
        variant="Primary"
        onClick={() => {
          finish().catch(() => undefined);
        }}
        disabled={busy}
        before={busy && <Spinner variant="Primary" fill="Solid" size="200" />}
      >
        <Text as="span" size="B400">
          Finish signing out
        </Text>
      </Button>
    </Box>
  );
}

/**
 * Shown when a stored session cannot be used any more: one the homeserver
 * ended, one that expired, one that failed to start. Each waits for the
 * user: nothing of the account is signed out of this device or deleted
 * until they press the button, whatever the cause looked like.
 */
function SessionEnded({ summary, dismiss }: { summary: AccountSummary; dismiss?: () => void }) {
  const backend = useAppBackend();
  const location = useLocation();
  const navigate = useNavigate();
  const resume = () => {
    const username = summary.userId && getMxIdLocalPart(summary.userId);
    const path = summary.homeserver
      ? getAddAccountViewPath(location, 'login', summary.homeserver, username ? { username } : {})
      : getAddAccountPath(location);
    navigate(
      getRecoveryLoginPath(new URL(path, window.location.origin), {
        slot: summary.slot,
        signIn: summary.signIn,
      })
    );
  };
  const ended = summary.attention === 'loggedOut';
  // The user asked the homeserver to delete the account, which ends the
  // session as it does, and as it does for other reasons: until the
  // homeserver refused, nobody knows whether the account is gone, whatever
  // the state of the session.
  const notKnown = unresolvedDeletion(summary.deletion);
  let since: SessionSince = 'ended';
  if (summary.attention === 'softLogout') since = 'expired';
  else if (!ended) since = 'startFailed';
  const [state, remove] = useAsyncCallback<void, Error, [(() => void) | undefined]>(
    useCallback(
      async (onDone) => {
        // Never as a deletion: nobody knows that the account is gone, and
        // the backend checks that the homeserver did end the session.
        await removeAccount(backend, summary.account, {
          signIn: summary.signIn,
          ended,
          deletionAcknowledged: notKnown,
        });
        onDone?.();
      },
      [backend, summary.account, summary.signIn, ended, notKnown]
    )
  );
  const who = summary.userId ?? 'this account';
  const busy = state.status === AsyncStatus.Loading;

  let text = `The session of ${who} has ended. Log in again to continue.`;
  if (summary.attention === 'softLogout') {
    text = `The session of ${who} has expired. Log in again to continue.`;
  } else if (summary.attention === 'startFailed' || (!ended && summary.phase === 'failed')) {
    text = `Dirac could not start ${who} on this device. Log in again to continue.`;
  }
  // What this device noted when it showed the account so, if it did.
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const timeZone = useTimeZone();
  const reason = sessionEndedReason(summary.whyEnded, hour24Clock, dateFormatString, timeZone);

  if (notKnown) {
    return (
      <Box
        direction="Column"
        gap="400"
        style={{ padding: config.space.S400 }}
        data-testid="session-ended"
        data-deletion={summary.deletion}
      >
        <DeletionNotKnown who={who} page={summary.deletion === 'onProviderPage'} since={since} />
        {state.status === AsyncStatus.Error && (
          <Text size="T300">{`Couldn't remove it from this device: ${state.error.message}`}</Text>
        )}
        <Button variant="Primary" onClick={resume} disabled={busy}>
          <Text as="span" size="B400">
            Log In Again
          </Text>
        </Button>
        <Button
          variant="Critical"
          fill="Soft"
          onClick={() => remove(dismiss).catch(() => undefined)}
          disabled={busy}
          before={busy && <Spinner variant="Critical" fill="Soft" size="200" />}
        >
          <Text as="span" size="B400">
            Remove from This Device
          </Text>
        </Button>
      </Box>
    );
  }

  return (
    <Box
      direction="Column"
      gap="400"
      style={{ padding: config.space.S400 }}
      data-testid="session-ended"
    >
      <Text>{text}</Text>
      {reason && (
        <Text size="T300" data-testid="session-ended-reason">
          {reason}
        </Text>
      )}
      {state.status === AsyncStatus.Error && (
        <Text size="T300">{`Couldn't sign it out of this device: ${state.error.message}`}</Text>
      )}
      <Button variant="Primary" onClick={resume} disabled={busy}>
        <Text as="span" size="B400">
          Log in again
        </Text>
      </Button>
      <Button
        variant="Secondary"
        fill="Soft"
        onClick={() => remove(dismiss).catch(() => undefined)}
        disabled={busy}
      >
        <Text as="span" size="B400">
          Remove from This Device
        </Text>
      </Button>
    </Box>
  );
}

function AccountProblem({ summary, dismiss }: { summary: AccountSummary; dismiss?: () => void }) {
  useEffect(() => {
    if (!dismiss) return undefined;
    return setOverlayBackHandler(
      () => {
        dismiss();
        return true;
      },
      { beforeModalHistory: true }
    );
  }, [dismiss]);
  const opening = accountOpening(summary);
  let content = <SessionEnded summary={summary} dismiss={dismiss} />;
  if (opening === 'signingOut') content = <SigningOut summary={summary} />;
  if (opening === 'clearUnfinished') content = <ClearUnfinished summary={summary} />;
  if (dismiss) {
    return (
      <Overlay open backdrop={<OverlayBackdrop />}>
        <OverlayCenter
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) dismiss();
          }}
        >
          <DialogTrap
            focusTrapOptions={{
              delayInitialFocus: false,
              clickOutsideDeactivates: false,
              allowOutsideClick: true,
              escapeDeactivates: (event) => {
                if (!event.isComposing) {
                  event.stopPropagation();
                  dismiss();
                }
                return false;
              },
            }}
          >
            <Dialog
              role="dialog"
              aria-modal
              aria-label={summary.userId ?? 'This account'}
              data-testid="account-recovery"
            >
              {content}
            </Dialog>
          </DialogTrap>
        </OverlayCenter>
      </Overlay>
    );
  }
  return (
    <SplashScreen>
      <Dialog>{content}</Dialog>
    </SplashScreen>
  );
}

function ClientSession({ children }: { children: ReactNode }) {
  const account = useAccount();
  const signIn = useSignIn();
  // Another account's client remounts this, at the same address or not: a
  // room navigation still looking up its space is dropped before the next
  // account's client renders.
  useLayoutEffect(() => cancelPendingNavigation, []);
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
    replica.reopen(account, signIn);
  }, [phase, replica, account, signIn]);
  const mediaClient = useMemo(
    () => (homeserver && slot ? makeMediaClient(homeserver, account, slot, signIn) : undefined),
    [homeserver, account, slot, signIn]
  );
  // Opened here and kept for as long as the client is mounted, so every room
  // list below reads a replica that is already there.
  const roomsStatus = useStreamStatus('rooms', {}, account);
  const roomCount = useStreamSize('rooms', {}, account);
  const roomsError = useStreamError('rooms', {}, account);

  // A room list from an earlier run is shown at once. On a first login there
  // is nothing to show until the first sync response has been applied. Where
  // the rooms stand is read with them, so none moves once it is shown.
  const listsKnown = useListsKnown(account);
  const noList = session !== undefined && !session.roomListLoaded && roomCount === 0;
  const waiting = !session || !listsKnown || noList;
  const loading = waiting || roomsStatus !== 'ready';
  // That view shows with the settings the account keeps.
  const [firstLogin, setFirstLogin] = useState(false);
  if (!firstLogin && noList) setFirstLogin(true);
  const settingsAwaited = useFirstViewWaits(account, firstLogin && !loading);
  // Once shown, the client stays mounted while the account starts again.
  const [ran, setRan] = useState(false);
  const shows =
    !waiting && roomsOnHand(roomsStatus, roomCount, roomsError) && !(firstLogin && settingsAwaited);
  if (!ran && phase === 'ready' && shows && mediaClient) setRan(true);
  // After that, only the account starting again (a cache clear, a takeover:
  // the user's own acts) covers the client, until its rooms are back. A rooms
  // stream that ends with an error and opens again on its own covers nothing:
  // what is on screen stays.
  const [restarting, setRestarting] = useState(false);
  if (ran && phase !== 'ready' && !restarting) setRestarting(true);
  if (restarting && phase === 'ready' && !loading) setRestarting(false);

  // A switch to this account is over once its client is on the screen.
  useLayoutEffect(() => {
    if (!ran) return;
    const pending = getPendingSwitch();
    if (pending && pending.account === account && pending.signIn === signIn) {
      endPendingSwitch(pending.seq, true);
    }
  }, [ran, account, signIn]);

  // Which account the page shows, and at which address, for the browser
  // suites: what the screen shows, not the address bar, which the router
  // changes a moment before.
  const { pathname, search, hash } = useLocation();
  useLayoutEffect(() => {
    if (!ran) return undefined;
    document.documentElement.dataset.account = account;
    document.documentElement.dataset.path = pathname + search + hash;
    return () => {
      if (document.documentElement.dataset.account === account) {
        delete document.documentElement.dataset.account;
      }
    };
  }, [ran, account, pathname, search, hash]);

  if (!ran || !mediaClient) {
    return (
      <>
        <SyncStatus />
        <BelowTopBanner>
          <ClientRootOptions />
          <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
            <SplashLoading />
          </Box>
        </BelowTopBanner>
      </>
    );
  }
  const covered = restarting || phase !== 'ready';
  return (
    <MediaClientProvider value={mediaClient}>
      {!covered && <SyncStatus />}
      <BelowTopBanner>
        <ReadFailureToasts key={signIn ?? account}>
          <DroppedSendNotice />
          <SettingsNews />
          {children}
        </ReadFailureToasts>
      </BelowTopBanner>
      {covered && (
        <Box
          style={{ position: 'fixed', inset: 0, zIndex: 1000 }}
          direction="Column"
          data-testid="client-restarting"
        >
          <SyncStatus />
          <SplashLoading />
        </Box>
      )}
    </MediaClientProvider>
  );
}

function reportNotificationError(error: unknown) {
  // eslint-disable-next-line no-console
  console.error('could not use a system notification:', error);
}

/**
 * Notifications the desktop app shows itself: a click opens its account at
 * what it was for.
 */
function useShellNotifications(active: string | undefined) {
  const [enabled] = useSetting('notifyHere');
  const [content] = useSetting('notifyContent');
  const quiet = useQuietHere();
  const switchTo = useSwitchAccount();
  const openVerification = useOpenVerification(active);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    // The window tells the app for all its windows.
    if (notifier() !== 'app' || !notifiesHere()) return;
    setShellNotificationSettings(enabled, content, [...quiet]).catch(reportNotificationError);
  }, [enabled, content, quiet]);

  useEffect(() => {
    if (notifier() !== 'app' || !notifiesHere()) return undefined;
    return onShellNotificationClick((click) => {
      const { account, opens, roomId, eventId } = click;
      const open = () => {
        const notified = { notified: true };
        if (opens === 'verification') return openVerification(account);
        // The ring's card shows over it.
        if ((opens === 'room' || opens === 'call') && roomId) {
          return switchTo(account, notifiedPlace(roomId, eventId), notified);
        }
        return switchTo(account, { kind: 'invites' }, notified);
      };
      open().then((outcome) => {
        if (outcome?.status === 'failed') reportNotificationError(outcome.message);
      }, reportNotificationError);
    });
  }, [switchTo, openVerification]);
}

/** Lets the browser suites of a development build switch accounts. */
function useSwitchForTests() {
  const switchTo = useSwitchAccount();
  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    const target = window as unknown as { diracSwitchAccount?: typeof switchTo };
    target.diracSwitchAccount = switchTo;
    return () => {
      if (target.diracSwitchAccount === switchTo) delete target.diracSwitchAccount;
    };
  }, [switchTo]);
}

// The device remembers the account on the screen for the next start, one
// write after the other, in the order the accounts were shown.
let rememberedChain: Promise<unknown> = Promise.resolve();
const rememberShownAccount = (backend: AppBackend, account: string) => {
  rememberedChain = rememberedChain
    .catch(() => undefined)
    .then(() => backend.client.request('accounts.setActive', { account }))
    .catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('could not remember the open account:', error);
    });
};

const FOREIGN_POP = 'data-account-handoff';

/** Makes the page usable again once the entry's own account is shown. */
const releaseForeignPop = () => {
  document.querySelectorAll(`[${FOREIGN_POP}]`).forEach((element) => {
    element.removeAttribute(FOREIGN_POP);
    element.removeAttribute('inert');
  });
};

/**
 * Back or Forward to an entry of another account changes the address before
 * the router renders it: until that account is on the screen, the page of
 * the account still shown cannot be used, so that nothing is done in it at
 * an address that is not its own.
 */
const useHoldOnForeignPop = (shown: string | undefined) => {
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const onPop = () => {
      const next = switchedOwner(window.history.state) ?? switchedOwner(window.history.state?.usr);
      if (!next || next.account === shownRef.current) {
        releaseForeignPop();
        return;
      }
      const layout = document.querySelector('[data-testid="client-layout"]');
      layout?.setAttribute('inert', '');
      layout?.setAttribute(FOREIGN_POP, '');
    };
    window.addEventListener('popstate', onPop, true);
    return () => window.removeEventListener('popstate', onPop, true);
  }, []);
};

/**
 * Keeps the current route mounted while a history entry's account starts, or
 * what its client waits for is not known yet, as right after the page loaded.
 */
const useUnavailableAccountHistory = (backend: AppBackend, shown: string | undefined) => {
  const switchTo = useSwitchAccount();
  const target = useRef<(EntryOwner & { key: string }) | undefined>(undefined);
  const blocker = useBlocker(
    useCallback<Exclude<Parameters<typeof useBlocker>[0], boolean>>(
      ({ nextLocation, historyAction }) => {
        if (historyAction !== 'POP') return false;
        const owner = switchedOwner(nextLocation.state) ?? historyOwner(nextLocation.key);
        if (!owner || owner.account === shown) return false;
        const summary = backend.accounts.get(owner.account);
        if (!summary || (showableAccount(summary) && showsAtOnce(backend, summary))) return false;
        if (
          owner.signIn !== undefined &&
          owner.signIn !== summary.signIn &&
          !(summary.signIn === undefined && accountOpening(summary) === 'waiting')
        )
          return false;
        target.current = { ...owner, key: nextLocation.key };
        return true;
      },
      [backend, shown]
    )
  );
  useEffect(() => {
    if (blocker.state !== 'blocked' || target.current?.key !== blocker.location.key) {
      return undefined;
    }
    let active = true;
    const { account, signIn } = target.current;
    const { pathname, search, hash } = blocker.location;
    const proceed = () => {
      if (active) blocker.proceed();
    };
    switchTo(
      account,
      { kind: 'path', path: pathname + search + hash },
      { history: { signIn, proceed } }
    ).then(
      (outcome) => {
        if (active && outcome.status !== 'opened') blocker.reset();
      },
      () => {
        if (active) blocker.reset();
      }
    );
    return () => {
      active = false;
    };
  }, [blocker, switchTo]);
};

function AccountRecoveryOverlay({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown: string | undefined;
}) {
  const recovery = useSyncExternalStore(subscribeAccountRecovery, getAccountRecovery);
  const location = useLocation();
  const dismiss = useCallback(() => {
    if (getAccountRecovery() === recovery) setAccountRecovery(undefined);
  }, [recovery]);
  const summary =
    recovery &&
    accounts.find(
      (one) =>
        one.slot === recovery.slot &&
        one.account === recovery.account &&
        one.signIn === recovery.signIn
    );
  const opening = summary && accountOpening(summary);
  const obsolete =
    recovery && (recovery.fromKey !== location.key || opening === 'ready' || opening === 'waiting');
  useEffect(() => {
    if (obsolete) dismiss();
  }, [obsolete, dismiss]);
  if (!summary || obsolete || summary.account === shown) return null;
  return <AccountProblem key={recovery?.seq} summary={summary} dismiss={dismiss} />;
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
  return <SplashLoading />;
}

/**
 * Picks the account the client shows and waits until it has something to
 * show. With no account left it sends the user to the login page.
 */
export function ClientRoot({ children }: ClientRootProps) {
  const backend = useAppBackend();
  const accounts = useStreamItems('accounts', {}, undefined);
  const accountsStatus = useStreamStatus('accounts', {}, undefined);
  const pending = useSyncExternalStore(subscribePendingSwitch, getPendingSwitch);
  const location = useLocation();
  const { key: locationKey } = location;
  const current = pickActiveAccount(accounts, backend.lastActive);

  // Which account this address is for, as the history entry says: the
  // router's state of the entry a switch made, else the switch on its way
  // (whose navigation a redirect of the router can have replaced), else
  // what the browser's entry was stamped with when it was shown. An entry
  // opens only in its own account: one whose account cannot be shown now
  // (signed out, removed, signed in again since) is not shown under another.
  const owner =
    switchedOwner(location.state) ??
    (pending && locationKey !== pending.fromKey
      ? { account: pending.account, signIn: pending.signIn }
      : undefined) ??
    historyOwner(locationKey);
  const ownerSummary = owner && accounts.find((summary) => summary.account === owner.account);
  const ownerShowable =
    showableAccount(ownerSummary) &&
    (owner?.signIn === undefined || ownerSummary?.signIn === owner.signIn);
  let preferred = backend.lastActive;
  let arrived = false;
  if (owner && owner.account !== current?.account && ownerShowable) {
    preferred = owner.account;
    arrived = true;
  }
  const ownerGone =
    !!owner && owner.account !== current?.account && !ownerShowable && accountsStatus === 'ready';
  const active = pickActiveAccount(accounts, preferred);
  useUnavailableAccountHistory(backend, active?.account);
  useWarmAccounts(accounts, active?.account);
  useShellNotifications(active?.account);
  // A tap on one of the Android app's notifications opens its account there.
  useNotificationTaps(accountsStatus === 'ready' && active !== undefined, active?.account);
  useSwitchForTests();
  useEffect(listenForChatLogCopies, []);
  // An account removed in another tab leaves this tab's list: what this tab
  // kept for it goes too.
  const listed = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (accountsStatus !== 'ready') return;
    const now = new Set(accounts.map((summary) => summary.account));
    listed.current.forEach((account) => {
      if (!now.has(account)) forgetAccountMessages(account);
    });
    listed.current = now;
  }, [accounts, accountsStatus]);

  const stale = isStaleClientEntry();
  useLayoutEffect(() => {
    if (active && !stale) markClientEntry();
  }, [active, locationKey, stale]);

  const account = active?.account;
  useLayoutEffect(() => {
    if (!account) return undefined;
    const show = () => {
      if (!document.hidden && document.hasFocus()) backend.client.showAccount(account);
    };
    show();
    window.addEventListener('focus', show);
    document.addEventListener('visibilitychange', show);
    return () => {
      window.removeEventListener('focus', show);
      document.removeEventListener('visibilitychange', show);
    };
  }, [account, backend]);
  const signIn = active?.signIn;
  // The account on the screen is the one the app opens to next time, and
  // the one this history entry belongs to. Nothing else records either: a
  // switch that never reached the screen leaves no trace.
  useLayoutEffect(() => {
    if (!account || ownerGone) return;
    if (backend.lastActive !== account) {
      backend.lastActive = account;
      rememberShownAccount(backend, account);
    }
    stampHistoryOwner(locationKey, { account, signIn });
    // Back or Forward to another account's entry made the page inert until
    // that account is on the screen (`useHoldOnForeignPop`).
    releaseForeignPop();
  }, [backend, account, signIn, locationKey, ownerGone]);
  useHoldOnForeignPop(account);

  const [accountRoute, setAccountRoute] = useState<{ account?: string; previousKey?: string }>({
    account,
  });

  const aroundPages = (page: ReactNode) => (
    <>
      <FeatureErrorBoundary label="Notifications">
        <AccountNotifications accounts={accounts} shown={account} />
      </FeatureErrorBoundary>
      {page}
      {/* For every account, whichever is open and wherever the user is. */}
      <FeatureErrorBoundary label="Device verification">
        <DeviceVerification accounts={accounts} shown={account} />
      </FeatureErrorBoundary>
      <FeatureErrorBoundary label="Incoming calls">
        <IncomingCalls accounts={accounts} shown={account} />
      </FeatureErrorBoundary>
      <AccountRecoveryOverlay accounts={accounts} shown={account} />
    </>
  );

  // On an account change that came with no address of its own (the open
  // account was removed, or chosen by a login), wait for the router to
  // replace the old address before the new account's section can save it.
  // A switch arrives at its own address; a fresh mount uses its URL.
  if (accountRoute.account !== account) {
    setAccountRoute({
      account,
      previousKey: !arrived && accountRoute.account && account ? locationKey : undefined,
    });
  } else if (account && accountRoute.previousKey !== undefined) {
    if (accountRoute.previousKey === locationKey) {
      return aroundPages(
        <Navigate to={getLastActivePath(account, signIn) ?? getHomePath()} replace />
      );
    }
    setAccountRoute({ account });
  }

  if (!active) return aroundPages(<LeaveForLogin />);
  const opening = accountOpening(active);
  if (opening !== 'ready' && opening !== 'waiting') {
    return aroundPages(<AccountProblem summary={active} />);
  }
  if (stale) return aroundPages(<Navigate replace to={getHomePath()} />);
  if (ownerGone)
    return aroundPages(
      <Navigate replace to={getLastActivePath(active.account, active.signIn) ?? getHomePath()} />
    );
  return aroundPages(
    // Mounted afresh for each sign-in, also one of the same user.
    <AccountProvider
      key={active.signIn ?? `${active.slot} ${active.account}`}
      account={active.account}
      signIn={active.signIn}
    >
      <ClientSession>
        <MessageKeysProvider>{children}</MessageKeysProvider>
      </ClientSession>
    </AccountProvider>
  );
}
