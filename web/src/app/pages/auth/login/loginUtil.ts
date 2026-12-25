import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BackendError } from '../../../../backend/client';
import { LoggedIn, LoginQrParams, ServerInfo, SsoAction } from '../../../../backend/protocol.gen';
import { ClientConfig, clientAllowedServer } from '../../../hooks/useClientConfig';
import { ErrorCode } from '../../../cs-errorcode';
import {
  deleteAfterLoginRedirectPath,
  getAfterLoginRedirectPath,
} from '../../afterLoginRedirectPath';
import { getHomePath } from '../../pathUtils';
import { AppBackend, waitForAccount } from '../../../state/backend';
import { useAppBackend } from '../../../components/BackendLoader';
import { tryAgainIn } from '../tryAgainIn';
import { inAppUnavailable, ssoInApp } from '../../../utils/desktop';
import { tellAlreadySignedIn } from '../../../utils/alreadySignedIn';
import { finishSsoDeparture, leaveAuthHistory } from '../authHistory';
import { useAuthFlow } from '../authFlow';
import { LeftLogin, takeLogin, tellLeftLogin } from '../leftLogin';
import {
  CanceledSignIn,
  isCanceled,
  isClaimed,
  isPageSlot,
  pageSignInEnded,
  pageSignInFailed,
  pageSignInsOver,
  runOnSlot,
} from '../addAccountAttempt';
import {
  announceSignIn,
  sentAgain,
  signInOn,
  signInOver,
  signInsSent,
  turnOf,
} from '../pageSignIns';
import type { MadeSession } from '../addAccountAttempt';
import { pathWithoutAddAccount } from '../addAccountPath';
import { isWithoutEncryption } from '../withoutEncryption';
import { accountSignedIn } from '../../../plugins/message-cache';
import { markSignIn } from '../../../features/recovery/signInVerificationState';
import {
  attemptToUse,
  pendingAccount,
  pendingAccountUsed,
  ssoAttemptExpired,
  untilListed,
  usableForLogin,
} from './pendingAccount';

export { rememberSsoAttempt, takeSsoAttempt } from './ssoAttempt';
export { pendingAccount, pendingAccountUsed };

export enum LoginError {
  ServerNotAllowed = 'ServerNotAllowed',
  InvalidServer = 'InvalidServer',
  /** The homeserver's certificate was refused (`certificateRefused`). */
  UntrustedCertificate = 'UntrustedCertificate',
  /** The homeserver would be reached without encryption (`notSecure`). */
  NotSecure = 'NotSecure',
  /** The homeserver answered the sign-in with a redirect (`redirected`). */
  Redirected = 'Redirected',
  UnsupportedServer = 'UnsupportedServer',
  Forbidden = 'Forbidden',
  UserDeactivated = 'UserDeactivated',
  InvalidRequest = 'InvalidRequest',
  RateLimited = 'RateLimited',
  /** This device has the account signed in already. */
  AlreadySignedIn = 'AlreadySignedIn',
  /** Single sign-on in the browser was given up, or took too long. */
  Cancelled = 'Cancelled',
  /** Another that was sent after it opens instead: nothing to say. */
  Replaced = 'Replaced',
  /** The app's sign-in window cannot open on this system; `detail` says why. */
  InAppUnavailable = 'InAppUnavailable',
  /**
   * Single sign-on came back after the sign-in it was started for ended
   * (the login page's account was used or removed meanwhile).
   */
  Expired = 'Expired',
  Unknown = 'Unknown',
}

/**
 * What the login screens say when the backend refused the homeserver's
 * certificate (`certificate` errors).
 */
export const certificateRefused =
  "The homeserver's certificate was refused: this device does not trust it, or it is out of date or for another address. If the homeserver uses a certificate authority of its own, install that authority on this device, then try again.";

/**
 * What the login screens say when the homeserver would be reached without
 * encryption, which the Android app refuses (`insecure` errors).
 */
export const notSecure = 'This server does not use a secure connection.';

/**
 * What the login screens say when the homeserver answered a sign-in with a
 * redirect, which the app does not follow with a password or a token
 * (`redirected` errors).
 */
export const redirected = 'The server redirected the sign-in to another address.';

/** A login that did not go through, with the reason the forms show. */
export class LoginFailure extends Error {
  readonly errcode: LoginError;

  /** How long the homeserver wants the next attempt to wait, when it says. */
  readonly retryAfterMs?: number;

  /** More of what went wrong, for the user. */
  readonly detail?: string;

  constructor(errcode: LoginError, retryAfterMs?: number, detail?: string) {
    super(errcode);
    this.name = 'LoginFailure';
    this.errcode = errcode;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
  }
}

/** What the forms say when the homeserver limited the attempts. */
export const rateLimitedMessage = (failure: LoginFailure): string =>
  `Too many attempts to log in. ${tryAgainIn(failure.retryAfterMs)}`;

/**
 * What the forms say when the account is on this device already and the
 * login cannot switch to it: the backend says why (it is being removed, or
 * signed out).
 */
export const alreadySignedInMessage = (detail?: string): string =>
  detail ?? 'This account is already on this device.';

/**
 * What the forms say for a failure the backend explains but the forms have
 * no words of their own for: a sign-in the homeserver accepted that could
 * not start on this device, for one, says why and whether the session it
 * made is still to be ended.
 */
export const unknownFailureMessage = (detail?: string): string =>
  detail ? `Couldn’t sign in. ${detail}` : 'Couldn’t sign in.';

const toLoginFailure = (error: unknown): LoginFailure => {
  if (error instanceof LoginFailure) return error;
  if (error instanceof CanceledSignIn) {
    return new LoginFailure(error.replaced ? LoginError.Replaced : LoginError.Cancelled);
  }
  if (!(error instanceof BackendError)) return new LoginFailure(LoginError.Unknown);
  if (error.code === 'unsupported') return new LoginFailure(LoginError.UnsupportedServer);
  if (error.code === 'cancelled') return new LoginFailure(LoginError.Cancelled);
  if (error.code === 'certificate') return new LoginFailure(LoginError.UntrustedCertificate);
  if (error.code === 'insecure') return new LoginFailure(LoginError.NotSecure);
  if (error.code === 'redirected') return new LoginFailure(LoginError.Redirected);
  if (error.code === 'conflict') {
    return new LoginFailure(LoginError.AlreadySignedIn, undefined, error.message);
  }
  const status = error.matrix?.status;
  if (status === 400) return new LoginFailure(LoginError.InvalidRequest);
  if (status === 429) {
    return new LoginFailure(LoginError.RateLimited, error.matrix?.retryAfterMs);
  }
  if (error.errcode === ErrorCode.M_USER_DEACTIVATED) {
    return new LoginFailure(LoginError.UserDeactivated);
  }
  if (status === 403) return new LoginFailure(LoginError.Forbidden);
  return new LoginFailure(LoginError.Unknown, undefined, error.message || undefined);
};

/** What a login on an Add Account attempt that ended tells the user. */
const ENDED = 'This form is no longer active. Close it and choose Add Account again.';

/** The session a login's result made anew, if it did: its user and device. */
export const signedInBy = (result: LoggedIn): MadeSession | undefined =>
  result.switched ? undefined : { userId: result.account, deviceId: result.deviceId };

const freshPendingAccount = async (backend: AppBackend, server: string): Promise<string> => {
  pendingAccountUsed();
  const fresh = await pendingAccount(backend);
  await backend.client.request('auth.discover', { server, withoutQr: true }, fresh);
  return fresh;
};

/**
 * The pending account a login or registration runs on: the page's, unless
 * a login in another tab has used it up since. Then a fresh one, pointed at
 * the same server, so that this login goes through as a login of its own
 * (and switches to the account if it is the one that tab signed in), as when
 * one that the pages sent before is still on it.
 */
export const usablePendingAccount = async (
  backend: AppBackend,
  account: string,
  server: string
): Promise<string> => {
  if (isPageSlot(account)) {
    const free = usableForLogin(backend, account) && !isClaimed(account) && !isCanceled(account);
    return free ? account : freshPendingAccount(backend, server);
  }
  // Asked before the wait, in which the claim of a slot that is gone may go.
  const claimed = isClaimed(account);
  // A request on its way, to Cancel and to another homeserver picked meanwhile.
  if (claimed && !isCanceled(account)) {
    await runOnSlot(
      backend,
      account,
      () => untilListed(backend, account),
      () => undefined
    );
  }
  // A canceled Add Account attempt signs in nowhere, also once its slot
  // is gone (a token the desktop's sign-in window brings back late).
  if (isCanceled(account)) throw new CanceledSignIn();
  if (usableForLogin(backend, account)) return account;
  // An Add Account attempt signs in on its own pending account or not at
  // all: never on another, which may be another tab's.
  if (claimed) throw new LoginFailure(LoginError.Expired, undefined, ENDED);
  return freshPendingAccount(backend, server);
};

/**
 * `usablePendingAccount` for a sign-in that is sent: of the pages' own, the
 * one sent last counts from here on (`pageSignIns`).
 */
export const slotToSendOn = async (
  backend: AppBackend,
  account: string,
  server: string
): Promise<string> => {
  if (!isPageSlot(account)) return usablePendingAccount(backend, account, server);
  const signIn = announceSignIn();
  try {
    signIn.key = await usablePendingAccount(backend, account, server);
    if (!signInsSent().includes(signIn)) throw new CanceledSignIn(true);
    return signIn.key;
  } catch (error) {
    signInOver(signIn);
    throw error;
  }
};

/**
 * A login went through. The pending account is used up, unless the login
 * switched to an account this device had already: then it stays a blank
 * login for the next.
 */
const loggedIn = (result: LoggedIn): LoggedIn => {
  if (!result.switched && !result.recovery) {
    pendingAccountUsed();
    // A new session: the texts of an account removed before are kept again.
    accountSignedIn(result.account);
    markSignIn(result.account, result.deviceId);
  }
  return result;
};

export type PasswordLogin = {
  /** The server picked on the page, as it was looked up. */
  server: string;
  user: string;
  password: string;
  deviceName: string;
  /**
   * The server of a full Matrix ID that is not the server picked on the
   * page: the login goes there instead.
   */
  otherServer?: string;
};

/** Looks up the homeserver of a full Matrix ID the user gave, for a login there. */
const discoverOther = async (
  backend: AppBackend,
  clientConfig: ClientConfig,
  account: string,
  otherServer: string
): Promise<void> => {
  if (!clientAllowedServer(clientConfig, otherServer)) {
    throw new LoginFailure(LoginError.ServerNotAllowed);
  }
  let info: ServerInfo;
  try {
    info = await backend.client.request(
      'auth.discover',
      { server: otherServer, withoutQr: true },
      account
    );
  } catch (error) {
    if (error instanceof BackendError && error.matrix?.status === 429) {
      throw new LoginFailure(LoginError.RateLimited, error.matrix.retryAfterMs);
    }
    if (error instanceof BackendError && error.code === 'certificate') {
      throw new LoginFailure(LoginError.UntrustedCertificate);
    }
    if (error instanceof BackendError && error.code === 'insecure') {
      throw new LoginFailure(LoginError.NotSecure);
    }
    throw new LoginFailure(LoginError.InvalidServer);
  }
  // One without encryption is signed in to only where it was picked, and the user chose to.
  if (isWithoutEncryption(info.baseUrl)) throw new LoginFailure(LoginError.NotSecure);
  if (!info.slidingSync) throw new LoginFailure(LoginError.UnsupportedServer);
};

/** Logs in and returns the account's key, its Matrix ID. */
export const loginWithPassword = async (
  backend: AppBackend,
  clientConfig: ClientConfig,
  pageAccount: string,
  { server, user, password, deviceName, otherServer }: PasswordLogin
): Promise<LoggedIn> => {
  try {
    const account = await slotToSendOn(backend, pageAccount, server);
    const result = await runOnSlot(
      backend,
      account,
      async () => {
        if (otherServer) await discoverOther(backend, clientConfig, account, otherServer);
        // Given up while the other homeserver was looked up.
        if (isCanceled(account)) throw new CanceledSignIn();
        return backend.client.request(
          'auth.loginPassword',
          { server: otherServer ?? server, user, password, deviceName },
          account
        );
      },
      signedInBy
    );
    return loggedIn(result);
  } catch (error) {
    throw toLoginFailure(error);
  }
};

/** What an expired single sign-on attempt tells the user. */
export const EXPIRED_SSO = 'This sign-in ended before the homeserver sent you back. Try again.';

/**
 * Logs in with a token single sign-on handed back. With `attempt`, the login
 * the sign-on was started for, it logs in there or not at all: a token that
 * comes back after another sign-in took that login's slot, or while it is
 * being cleaned up, starts nothing. One the backend no longer lists at all
 * logs in on a blank login of its own (`attemptToUse`).
 */
export const loginWithToken = async (
  backend: AppBackend,
  account: string,
  server: string,
  token: string,
  deviceName: string,
  attempt?: string
): Promise<LoggedIn> => {
  try {
    if (attempt !== undefined && isCanceled(attempt)) throw new CanceledSignIn();
    if (attempt !== undefined && !attemptToUse(backend, attempt)) pageSignInEnded(attempt);
    if (ssoAttemptExpired(backend, attempt)) {
      throw new LoginFailure(LoginError.Expired, undefined, EXPIRED_SSO);
    }
    const target = attemptToUse(backend, attempt) ?? (await slotToSendOn(backend, account, server));
    const result = await runOnSlot(
      backend,
      target,
      () => backend.client.request('auth.loginToken', { server, token, deviceName }, target),
      signedInBy
    );
    return loggedIn(result);
  } catch (error) {
    throw toLoginFailure(error);
  }
};

/**
 * Signs in with a QR code, shown here or `scanned` from the device that is
 * signed in. `onSlot` is told the pending account it runs on, whose
 * `auth.qr` stream says what there is to do.
 */
export const loginWithQr = async (
  backend: AppBackend,
  account: string,
  params: LoginQrParams,
  onSlot: (slot: string) => void
): Promise<LoggedIn> => {
  try {
    const target = await slotToSendOn(backend, account, params.server);
    onSlot(target);
    const result = await runOnSlot(
      backend,
      target,
      () => backend.client.request('auth.loginQr', params, target),
      signedInBy
    );
    return loggedIn(result);
  } catch (error) {
    throw toLoginFailure(error);
  }
};

/** The sign-on the system's browser is out for. */
let inBrowser: { slot: string; server: string } | undefined;

/**
 * Single sign-on in the system's browser, where the host offers it: the
 * backend opens the browser and waits for it to come back.
 */
export const loginWithSso = async (
  backend: AppBackend,
  account: string,
  server: string,
  idpId: string | undefined,
  deviceName: string,
  action?: SsoAction
): Promise<LoggedIn> => {
  try {
    // Begun again, it stays on its account, where the backend ends the wait
    // for the one before.
    const before = inBrowser;
    const again =
      before?.server === server && usableForLogin(backend, before.slot) && !isCanceled(before.slot);
    const target = again ? before.slot : await slotToSendOn(backend, account, server);
    const signIn = again && signInOn(target);
    if (signIn) sentAgain(signIn);
    const wait = { slot: target, server };
    inBrowser = wait;
    const result = await runOnSlot(
      backend,
      target,
      () =>
        backend.client
          .request('auth.loginSso', { server, idpId, deviceName, action }, target)
          .finally(() => {
            if (inBrowser === wait) inBrowser = undefined;
          }),
      signedInBy
    );
    return loggedIn(result);
  } catch (error) {
    throw toLoginFailure(error);
  }
};

/**
 * Single sign-on in a window of the desktop app, which uses the app's proxy
 * where the system browser would not: the window stops where the homeserver
 * sends it back, and the token it carries logs in.
 */
export const loginWithSsoInApp = async (
  backend: AppBackend,
  account: string,
  server: string,
  idpId: string | undefined,
  deviceName: string,
  action?: SsoAction
): Promise<LoggedIn> => {
  // Never loaded: the window stops there.
  const back = `http://127.0.0.1/dirac-sso/${crypto.randomUUID()}`;
  let token: string;
  let attempt: string;
  try {
    attempt = await slotToSendOn(backend, account, server);
    const slot = attempt;
    // The window's token is redeemed only if the attempt still stands
    // when it comes (`loginWithToken` checks again).
    token = await runOnSlot(
      backend,
      slot,
      async () => {
        const { url } = await backend.client.request(
          'auth.ssoUrl',
          { server, redirectUrl: back, idpId, action },
          slot
        );
        return ssoInApp(url, back);
      },
      () => undefined
    );
  } catch (error) {
    if (
      error instanceof BackendError ||
      error instanceof CanceledSignIn ||
      error instanceof LoginFailure
    ) {
      throw toLoginFailure(error);
    }
    const unavailable = inAppUnavailable(error);
    if (unavailable !== undefined) {
      throw new LoginFailure(LoginError.InAppUnavailable, undefined, unavailable);
    }
    throw new LoginFailure(LoginError.Cancelled);
  }
  // On the login the window was opened for, or none.
  return loginWithToken(backend, account, server, token, deviceName, attempt);
};

/**
 * Opens the app once the account that just logged in is ready. A login
 * that switched to an account this device had signed in already opens
 * that account at once, as it is, and says so; if the switch itself fails
 * (the account went meanwhile), the page stays, and this returns what to
 * say. In Add Account the dialog opens the account itself (`AuthFlow`).
 */
export const useLoginComplete = (
  done?: Pick<LoggedIn, 'account' | 'switched' | 'recovery'> &
    Pick<LeftLogin, 'sessionLeft' | 'times'>,
  ssoAttempt?: string
): string | undefined => {
  const navigate = useNavigate();
  const backend = useAppBackend();
  const account = done?.account;
  const switched = done?.switched ?? false;
  const recovery = done?.recovery;
  const times = done?.times;
  const sessionLeft = done?.sessionLeft ?? false;
  const [switchFailure, setSwitchFailure] = useState<string>();
  const { openAccount } = useAuthFlow();
  /** The account this waits for: whoever shows it goes, it is opened. */
  const waitsFor = useRef<LeftLogin | undefined>(undefined);
  useEffect(
    () => () => {
      if (waitsFor.current) tellLeftLogin(waitsFor.current);
    },
    []
  );

  useEffect(() => {
    setSwitchFailure(undefined);
    waitsFor.current = undefined;
    if (!account) return undefined;
    takeLogin(account);
    if (openAccount) {
      openAccount({ account, switched, sessionLeft, ssoAttempt, recovery });
      return undefined;
    }
    let alive = true;
    waitsFor.current = { account, switched, sessionLeft };
    // One the pages sent after it may still be under way, and open instead.
    const turn = turnOf(account);
    const open = () => {
      waitsFor.current = undefined;
      if (!turn.take()) return;
      pageSignInsOver();
      backend.lastActive = account;
      // Add Account, asked for while nobody was signed in, is not opened
      // over the first account's page.
      const savedPath = getAfterLoginRedirectPath();
      const afterLoginRedirectUrl = savedPath && pathWithoutAddAccount(savedPath);
      finishSsoDeparture(ssoAttempt, afterLoginRedirectUrl);
      deleteAfterLoginRedirectPath();
      // The app takes the place of the sign-in pages in the history, so
      // that Back on its first page leaves it. Going back over them may
      // unmount this page; the navigation happens all the same.
      leaveAuthHistory(() => navigate(afterLoginRedirectUrl ?? getHomePath(), { replace: true }));
      if (switched) tellAlreadySignedIn({ account, sessionLeft });
    };
    /** Whether it is still this page's to go on with the account. */
    const inTurn = async (): Promise<boolean> => {
      const comes = await turn.comes();
      if (alive && !comes) waitsFor.current = undefined;
      return alive && comes;
    };
    const run = async () => {
      if (switched) {
        if (!(await inTurn())) return;
        await backend.client.request('accounts.setActive', { account });
      } else await waitForAccount(backend, account);
      if (!(await inTurn())) return;
      if (!switched) {
        backend.client.request('accounts.setActive', { account }).catch(() => undefined);
      }
      open();
    };
    run().catch(async (error: unknown) => {
      if (!(await inTurn())) return;
      waitsFor.current = undefined;
      pageSignInFailed(account);
      const why = error instanceof Error ? error.message : String(error);
      setSwitchFailure(
        switched
          ? `${account} is already signed in on this device, but Dirac could not switch to it: ${why}`
          : why
      );
    });
    return () => {
      alive = false;
    };
  }, [account, switched, sessionLeft, times, backend, navigate, ssoAttempt, openAccount, recovery]);
  return switchFailure;
};
