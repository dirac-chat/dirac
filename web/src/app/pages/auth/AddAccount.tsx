import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Header,
  Icon,
  IconButton,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  Scroll,
  Text,
  color,
  config,
} from 'folds';
import { NavigationType, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useAuthKeyboard } from './useAuthKeyboard';
import { OverlayCenter } from '../../components/OverlayCenter';
import { DialogTrap } from '../../components/DialogTrap';
import { useAppBackend } from '../../components/BackendLoader';
import { FullScreenView } from '../../components/FullScreenView';
import { useClientConfig } from '../../hooks/useClientConfig';
import { AuthServerProvider, ServerPendingProvider } from '../../hooks/useAuthServer';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { SwitchOutcome, useSwitchAccount } from '../../hooks/useSwitchAccount';
import { getLastActivePath } from '../lastActivePath';
import { AppBackend, isLoggedIn, pickActiveAccount, waitForAccount } from '../../state/backend';
import { tellAlreadySignedIn } from '../../utils/alreadySignedIn';
import { mobileOrTablet } from '../../utils/user-agent';
import {
  AddAccountView,
  addAccountServer,
  addAccountRecovery,
  addAccountView,
  fillsIn,
  getAddAccountPath,
  getAddAccountViewPath,
  withAddAccountServer,
  withOtherAddAccountServer,
  withoutAddAccount,
} from './addAccountPath';
import { AddAccountAttempt, settleClaims, wasVoided } from './addAccountAttempt';
import { AuthFlow, AuthFlowProvider, SignedIn } from './authFlow';
import { authEntryDepth, leaveAuthFlow, leaveAuthHistory, markAuthEntry } from './authHistory';
import { Login } from './login';
import { TokenLogin } from './login/TokenLogin';
import { Register } from './register';
import { ResetPassword } from './reset-password';
import { ServerInfoLoader } from './ServerInfoLoader';
import { ServerPicker } from './ServerPicker';
import { serverFromInput, serverOfAddress } from './serverAddress';
import { KeptFieldsScope } from './keptFields';
import { setOverlayBackHandler } from '../client/androidBack';
import * as css from './styles.css';

/** The channel the sign-on window hands its token over on (`public/sso-return.js`). */
const SSO_CHANNEL = 'dirac-add-account-sso';

/** The page the sign-on window comes back to, with the sign-on's ID. */
const ssoReturnAddress = (departure: string): string => {
  const url = new URL('sso-return.html', `${window.location.origin}${import.meta.env.BASE_URL}`);
  url.search = new URLSearchParams({ attempt: departure }).toString();
  return url.toString();
};

/** The history entry of a dialog page names the attempt it was opened for. */
const ENTRY_ATTEMPT = '__diracAddAccount';

/** Attempts of this tab that ended: Back or Forward onto one of their pages does not open it again. */
const ended = new Set<string>();

/** What a switch that failed after the dialog closed says, when it opens again to say it. */
let carriedFailure: string | undefined;

const CANCELED_OR_REPLACED = 'This sign-in was canceled or replaced by another. Start it again.';

function AddAccountFailure({ message }: { message: string }) {
  return (
    <Box
      style={{
        backgroundColor: color.Critical.Container,
        color: color.Critical.OnContainer,
        padding: config.space.S300,
        borderRadius: config.radii.R400,
      }}
      alignItems="Start"
      gap="300"
      role="alert"
      data-testid="add-account-failure"
    >
      <Icon size="300" filled src={Icons.Warning} />
      <Text size="T300">
        <b>{message}</b>
      </Text>
    </Box>
  );
}

const entryAttempt = (): string | undefined => {
  const state = window.history.state as Record<string, unknown> | null;
  const value = state?.[ENTRY_ATTEMPT];
  return typeof value === 'string' ? value : undefined;
};

/**
 * Goes back over the dialog's own history entries, after any surface open
 * over it gave up its own: to the page under the dialog when this tab has
 * it, or else to the dialog's first entry (the tab started on it, as after a
 * reload). Says which.
 */
const backOverDialog = (): Promise<'under' | 'first'> =>
  new Promise((resolve) => {
    navigateAfterModalHistory(() => {
      const depth = authEntryDepth();
      const { idx } = (window.history.state ?? {}) as { idx?: unknown };
      if (depth > 0 && typeof idx === 'number' && idx >= depth) {
        leaveAuthFlow();
        let fallback = 0;
        const onPop = () => {
          window.clearTimeout(fallback);
          // The router handles the same event first.
          window.setTimeout(() => resolve('under'), 0);
        };
        fallback = window.setTimeout(() => {
          window.removeEventListener('popstate', onPop);
          resolve('under');
        }, 500);
        window.addEventListener('popstate', onPop, { once: true });
        window.history.go(-depth);
        return;
      }
      leaveAuthHistory(() => resolve('first'));
    });
  });

type DialogProps = {
  view: AddAccountView;
  backend: AppBackend;
  /** Whether the address still shows the dialog. */
  shown: () => boolean;
};

/**
 * Signs in a further account over the page of the account that is open,
 * which stays as it is underneath: Cancel, Escape and Back return to it, and
 * the account that signs in is opened at its Home.
 *
 * Each attempt signs in on a pending account of its own
 * (`AddAccountAttempt`). A sign-in completes only for the attempt that is
 * the dialog's current one and was not given up: Cancel, Back, another
 * homeserver picked while something is on its way, or the dialog closing
 * any other way give it up, and what it still makes is signed out again.
 * Single sign-on in the browser runs in a window of its own, so this page,
 * its call and its drafts stay as they are; its token comes back to this
 * tab alone and is never part of an address here.
 */
function AddAccountDialog({ view, backend, shown: stillShown }: DialogProps) {
  const clientConfig = useClientConfig();
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const switchTo = useSwitchAccount();
  const screenSize = useScreenSizeContext();
  const fullScreen = useFrameAsOpened(screenSize === ScreenSize.Mobile || mobileOrTablet());
  const [failure, setFailure] = useState<string | undefined>(() => {
    const carried = carriedFailure;
    carriedFailure = undefined;
    return carried;
  });

  // A page of an attempt that ended, reached by Back or Forward: it closes
  // again at once instead of opening the dialog.
  const [stale] = useState(() => {
    const id = entryAttempt();
    return navigationType === NavigationType.Pop && id !== undefined && ended.has(id);
  });
  const latestLocation = useRef(location);
  latestLocation.current = location;
  useLayoutEffect(() => {
    if (stale) navigate(withoutAddAccount(latestLocation.current), { replace: true });
  }, [stale, navigate]);

  const attempt = useRef<AddAccountAttempt | undefined>(undefined);
  if (!attempt.current)
    attempt.current = new AddAccountAttempt(backend, addAccountRecovery(location.search));
  // Bumped for each new attempt: the pages start again on its slot.
  const [generation, setGeneration] = useState(0);
  // Single sign-on in its own window comes back with a token for one
  // sign-on: taken only for the one this dialog's attempt waits for.
  const [ssoToken, setSsoToken] = useState<{ token: string; departure: string; slot: string }>();
  const giveUp = useCallback(() => {
    const { current } = attempt;
    if (!current) return;
    current.cancel();
    ended.add(current.id);
  }, []);
  const opening = useRef(false);
  // The dialog is going, and the account that signed in not opened yet: Cancel
  // still counts.
  const leaving = useRef(false);
  // The account that signed in and is about to be opened.
  const openingFor = useRef<string | undefined>(undefined);
  /** Whether a sign-in is on its way: sent, or answered with its account still starting. */
  const underWay = useCallback(
    () => attempt.current?.busy() || (openingFor.current !== undefined && !opening.current),
    []
  );
  const renew = useCallback(() => {
    giveUp();
    openingFor.current = undefined;
    attempt.current = new AddAccountAttempt(
      backend,
      addAccountRecovery(latestLocation.current.search)
    );
    setGeneration((n) => n + 1);
    setSsoToken(undefined);
  }, [backend, giveUp]);

  // The dialog's pages are entries of the history, marked as the sign-in
  // pages' are, so that leaving it can go back over all of them, and with
  // the attempt they belong to.
  useLayoutEffect(() => {
    if (stale) return;
    markAuthEntry(navigationType);
    const id = attempt.current?.id;
    if (id && entryAttempt() !== id) {
      window.history.replaceState({ ...window.history.state, [ENTRY_ATTEMPT]: id }, '');
    }
  }, [location.key, navigationType, stale, generation]);

  // Closed without an account opened (Back, a route change, the client
  // leaving): the attempt is given up.
  useEffect(
    () => () => {
      leaveAuthFlow();
      if (!opening.current) giveUp();
    },
    [giveUp]
  );

  // Another page of the dialog while a sign-in is on its way: that one is
  // given up, and the new page starts afresh.
  const shownView = useRef(view);
  useEffect(() => {
    if (shownView.current === view) return;
    shownView.current = view;
    if (underWay()) renew();
  }, [view, renew, underWay]);

  const maxHeight = useAuthKeyboard();
  const asked = addAccountServer(location.search);
  const { server, refused } = serverOfAddress(clientConfig, asked);
  useEffect(() => {
    if (stale || asked === server) return;
    const corrected = refused ? withOtherAddAccountServer : withAddAccountServer;
    navigate(corrected(location, server), { replace: true });
  }, [asked, server, refused, location, navigate, stale]);

  // Picking the server that is already picked looks it up again.
  const [lookup, setLookup] = useState(0);
  // The homeserver field shows another address than `server`.
  const [edited, setEdited] = useState(false);
  const selectServer = useCallback(
    (picked: string) => {
      const next = serverFromInput(picked);
      if (next === server) {
        setLookup((n) => n + 1);
        return;
      }
      if (underWay()) renew();
      navigate(getAddAccountViewPath(location, view, next), { replace: true });
    },
    [navigate, location, view, server, renew, underWay]
  );

  useEffect(() => {
    if (!('BroadcastChannel' in window)) return undefined;
    const channel = new BroadcastChannel(SSO_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as { attempt?: unknown; loginToken?: unknown } | null;
      if (typeof data?.attempt !== 'string' || typeof data.loginToken !== 'string') return;
      const { attempt: departure, loginToken: token } = data;
      const { current } = attempt;
      const take = () => {
        const awaited = attempt.current?.arrive(departure);
        if (awaited) {
          setFailure(undefined);
          setSsoToken({ token, departure, slot: awaited.slot });
        } else if (wasVoided(departure) && !attempt.current?.succeeded) {
          setFailure(CANCELED_OR_REPLACED);
        }
      };
      if (current) current.idle().then(take);
      else take();
    };
    return () => channel.close();
  }, []);

  /**
   * Back to the page under the dialog, as it was. Nothing once the address
   * has moved on (an account opened, Back), as when the dialog's focus trap
   * lets go as it unmounts.
   */
  const leave = useCallback(() => {
    if (!stillShown()) return;
    backOverDialog().then((where) => {
      if (where === 'first') {
        navigate(withoutAddAccount(latestLocation.current), { replace: true });
      }
    });
  }, [navigate, stillShown]);

  const cancel = useCallback(() => {
    if (opening.current) {
      // Not from the focus trap that lets go as the dialog unmounts.
      if (leaving.current && stillShown()) giveUp();
      return;
    }
    giveUp();
    leave();
  }, [giveUp, leave, stillShown]);

  // The attempt belongs to the sign-in it was started from: signed out (in
  // any tab), it takes the attempt and the dialog with it.
  const origin = useRef(pickActiveAccount(backend.accounts.all(), backend.lastActive)?.signIn);
  useEffect(
    () =>
      backend.accounts.subscribe(() => {
        const from = origin.current;
        if (from === undefined || opening.current) return;
        const still = backend.accounts
          .all()
          .some((each) => each.signIn === from && isLoggedIn(each) && !each.cleaning);
        if (!still) cancel();
      }),
    [backend, cancel]
  );

  // Android's Back goes to the dialog's page before it, or closes it, and
  // never past it: the client's own handling would leave the app from Home.
  useLayoutEffect(
    () =>
      setOverlayBackHandler(() => {
        if (authEntryDepth() > 1) window.history.back();
        else cancel();
        return true;
      }),
    [cancel]
  );

  // The same for the dialog's whole life, and once per account: the forms
  // call it from an effect, which runs again as the address changes while
  // the account opens.
  const latest = useRef({ switchTo, navigate });
  latest.current = { switchTo, navigate };
  const openAccount = useCallback(
    ({ account, switched, sessionLeft, recovery }: SignedIn) => {
      const mine = attempt.current;
      if (!mine || mine.canceled || openingFor.current === account) return;
      openingFor.current = account;
      setFailure(undefined);
      const givenUp = () => mine.canceled || attempt.current !== mine;
      const run = async () => {
        let restored: string | undefined;
        if (recovery) {
          opening.current = true;
          const signIn = await mine.confirmRecovery();
          await waitForAccount(backend, account, signIn);
          restored = getLastActivePath(account, signIn);
        } else if (!switched) {
          // The account list names the account by its user a moment after
          // the sign-in answered (the account's worker answers, the list
          // comes from another): waited for, never taken for a sign-in of
          // someone else's.
          await waitForAccount(backend, account);
          if (givenUp()) return;
          // A sign-in of an attempt given up is not this one's to open (its
          // own end signs it out again).
          if (`pending:${backend.accounts.get(account)?.slot}` !== mine.taken) {
            openingFor.current = undefined;
            return;
          }
        }
        // Given up while the account started: signed out again by that.
        if (givenUp()) return;
        opening.current = true;
        ended.add(mine.id);
        const shown = pickActiveAccount(backend.accounts.all(), backend.lastActive)?.account;
        if (switched && account === shown) {
          mine.finish(switched);
          leave();
          tellAlreadySignedIn({ account, sessionLeft, stayed: true });
          return;
        }
        // The account's Home follows the page under the dialog, where the
        // dialog's own pages were.
        leaving.current = !recovery;
        const where = await backOverDialog();
        // The dialog goes before the account is waited for: no Cancel is left
        // that would come too late.
        if (where === 'first') {
          latest.current.navigate(withoutAddAccount(latestLocation.current), {
            replace: true,
            flushSync: true,
          });
        }
        leaving.current = false;
        if (givenUp()) return;
        mine.finish(switched);
        const outcome = await latest.current
          .switchTo(account, restored ? { kind: 'path', path: restored } : { kind: 'home' }, {
            replace: where === 'first',
          })
          .catch(
            (error: unknown): SwitchOutcome => ({
              status: 'failed',
              reason: 'refused',
              message: error instanceof Error ? error.message : String(error),
            })
          );
        if (outcome.status === 'failed') {
          // Said in the dialog, opened again over the page it was over.
          carriedFailure = switched
            ? `${account} is already signed in on this device, but Dirac could not switch to it: ${outcome.message}`
            : `${account} is signed in, but Dirac could not open it: ${outcome.message}`;
          latest.current.navigate(getAddAccountPath(latestLocation.current));
          return;
        }
        if (switched && outcome.status === 'opened') tellAlreadySignedIn({ account, sessionLeft });
      };
      run().catch((error: unknown) => {
        // What came of one given up is nothing to the one after it.
        if (givenUp()) return;
        openingFor.current = undefined;
        opening.current = false;
        setFailure(error instanceof Error ? error.message : String(error));
      });
    },
    [backend, leave]
  );

  const startOver = useCallback(() => {
    if (!attempt.current?.canceled) renew();
  }, [renew]);

  const pendingSlot = useCallback(
    () => (attempt.current ?? new AddAccountAttempt(backend)).slot(),
    [backend]
  );
  const flow: AuthFlow = useMemo(
    () => ({
      loginPath: (to, fill) => getAddAccountViewPath(location, 'login', to, fill),
      registerPath: (to) => getAddAccountViewPath(location, 'register', to),
      resetPasswordPath: (to) => getAddAccountViewPath(location, 'reset', to),
      sso: {
        returnUrl: (_server, departure) => ssoReturnAddress(departure),
        depart: (departure, slot, to) => attempt.current?.depart(departure, to, slot) ?? false,
        popup: true,
      },
      pendingSlot,
      inDialog: true,
      openAccount,
      startOver,
    }),
    // A new attempt is a new flow: the pages start again on its slot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [location, openAccount, startOver, pendingSlot, generation]
  );

  if (stale) return null;

  let page = <Login />;
  let title = 'Add Account';
  if (view === 'register') {
    page = <Register />;
    title = 'Create Account';
  } else if (view === 'reset') {
    page = <ResetPassword />;
    title = 'Reset Password';
  }

  const body = (
    <Box className={css.AddAccountContent} direction="Column" data-testid="add-account">
      <Box direction="Column" gap="400">
        <Text size="T300" priority="300">
          {view === 'login'
            ? 'Sign in to another account. Your other accounts will stay signed in.'
            : 'Your other accounts will stay signed in.'}
        </Text>
        {failure && <AddAccountFailure message={failure} />}

        <ServerPicker
          server={server}
          serverList={clientConfig.homeserverList ?? []}
          allowCustomServer={clientConfig.allowCustomHomeservers}
          onServerChange={selectServer}
          onEditedChange={setEdited}
        />
      </Box>
      <AuthFlowProvider value={flow}>
        <AuthServerProvider value={server}>
          <ServerPendingProvider value={edited}>
            <KeptFieldsScope key={view}>
              <ServerInfoLoader key={generation} lookup={lookup}>
                {ssoToken && (
                  <TokenLogin
                    key={ssoToken.departure}
                    token={ssoToken.token}
                    ssoAttempt={ssoToken.departure}
                    slot={ssoToken.slot}
                  />
                )}
                {/* No form reads a query that is not for its homeserver. */}
                {!(refused && fillsIn(location.search)) && page}
              </ServerInfoLoader>
            </KeptFieldsScope>
          </ServerPendingProvider>
        </AuthServerProvider>
      </AuthFlowProvider>
    </Box>
  );

  const frame = (
    <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
      <Header size="500" style={{ padding: config.space.S200, paddingLeft: config.space.S400 }}>
        <Box grow="Yes">
          <Text size="H4">{title}</Text>
        </Box>
        <Box shrink="No">
          <IconButton size="300" radii="300" onClick={cancel} aria-label="Cancel">
            <Icon src={Icons.Cross} />
          </IconButton>
        </Box>
      </Header>
      <Scroll style={{ maxHeight }} size="300" hideTrack>
        {body}
      </Scroll>
    </Box>
  );

  if (fullScreen) {
    return (
      <FullScreenView
        label="Add Account"
        scope="add-account"
        requestClose={cancel}
        // The dialog's pages are entries of the history themselves.
        manageHistory={false}
        boxed={mobileOrTablet() ? undefined : '300'}
        fits
      >
        {frame}
      </FullScreenView>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          requestClose={cancel}
          focusTrapOptions={{
            // A click beside the dialog does not throw away what was typed.
            clickOutsideDeactivates: false,
          }}
        >
          <Modal
            size="300"
            variant="Surface"
            flexHeight
            role="dialog"
            aria-modal
            aria-label={title}
            data-testid="add-account-dialog"
          >
            {frame}
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Add Account over the signed-in pages, when their address asks for it
 * (`getAddAccountPath`). Also, in every signed-in tab, ends what canceled
 * attempts of any tab left behind (`settleClaims`).
 */
export function AddAccount() {
  const backend = useAppBackend();
  const { search } = useLocation();
  useEffect(() => {
    settleClaims(backend);
    return backend.accounts.subscribe(() => settleClaims(backend));
  }, [backend]);
  const shownSearch = useRef(search);
  shownSearch.current = search;
  const shown = useCallback(() => addAccountView(shownSearch.current) !== undefined, []);
  const view = addAccountView(search);
  if (!view) return null;
  return <AddAccountDialog view={view} backend={backend} shown={shown} />;
}
