import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { BackendError } from '../../../../backend/client';
import { ServerInfo, SsoAction } from '../../../../backend/protocol.gen';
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

export enum LoginError {
  ServerNotAllowed = 'ServerNotAllowed',
  InvalidServer = 'InvalidServer',
  UnsupportedServer = 'UnsupportedServer',
  Forbidden = 'Forbidden',
  UserDeactivated = 'UserDeactivated',
  InvalidRequest = 'InvalidRequest',
  RateLimited = 'RateLimited',
  /** This device has the account signed in already. */
  AlreadySignedIn = 'AlreadySignedIn',
  /** Single sign-on in the browser was given up, or took too long. */
  Cancelled = 'Cancelled',
  /** The app's sign-in window cannot open on this system; `detail` says why. */
  InAppUnavailable = 'InAppUnavailable',
  Unknown = 'Unknown',
}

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

export const ALREADY_SIGNED_IN_MESSAGE = 'This account is already signed in on this device.';

const toLoginFailure = (error: unknown): LoginFailure => {
  if (error instanceof LoginFailure) return error;
  if (!(error instanceof BackendError)) return new LoginFailure(LoginError.Unknown);
  if (error.code === 'unsupported') return new LoginFailure(LoginError.UnsupportedServer);
  if (error.code === 'cancelled') return new LoginFailure(LoginError.Cancelled);
  if (error.code === 'conflict') return new LoginFailure(LoginError.AlreadySignedIn);
  const status = error.matrix?.status;
  if (status === 400) return new LoginFailure(LoginError.InvalidRequest);
  if (status === 429) {
    return new LoginFailure(LoginError.RateLimited, error.matrix?.retryAfterMs);
  }
  if (error.errcode === ErrorCode.M_USER_DEACTIVATED) {
    return new LoginFailure(LoginError.UserDeactivated);
  }
  if (status === 403) return new LoginFailure(LoginError.Forbidden);
  return new LoginFailure(LoginError.Unknown);
};

let pending: Promise<string> | undefined;

/**
 * The pending account that logins run on. One is enough at a time: a login
 * that was started and abandoned is picked up again instead of piling up.
 */
export const pendingAccount = (backend: AppBackend): Promise<string> => {
  if (!pending) {
    const existing = backend.accounts.all().find((account) => account.phase === 'pending');
    pending = existing
      ? Promise.resolve(existing.account)
      : backend.client.request('accounts.beginLogin', {}).then((result) => result.account);
    pending.catch(() => {
      pending = undefined;
    });
  }
  return pending;
};

/** The pending account became a signed-in one, by registering: the next login needs another. */
export const pendingAccountUsed = () => {
  pending = undefined;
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

/** Logs in and returns the account's key, its Matrix ID. */
export const loginWithPassword = async (
  backend: AppBackend,
  clientConfig: ClientConfig,
  account: string,
  { server, user, password, deviceName, otherServer }: PasswordLogin
): Promise<string> => {
  try {
    if (otherServer) {
      if (!clientAllowedServer(clientConfig, otherServer)) {
        throw new LoginFailure(LoginError.ServerNotAllowed);
      }
      let info: ServerInfo;
      try {
        info = await backend.client.request('auth.discover', { server: otherServer }, account);
      } catch {
        throw new LoginFailure(LoginError.InvalidServer);
      }
      if (!info.slidingSync) throw new LoginFailure(LoginError.UnsupportedServer);
    }
    const result = await backend.client.request(
      'auth.loginPassword',
      { server: otherServer ?? server, user, password, deviceName },
      account
    );
    pending = undefined;
    return result.account;
  } catch (error) {
    throw toLoginFailure(error);
  }
};

export const loginWithToken = async (
  backend: AppBackend,
  account: string,
  server: string,
  token: string,
  deviceName: string
): Promise<string> => {
  try {
    const result = await backend.client.request(
      'auth.loginToken',
      { server, token, deviceName },
      account
    );
    pending = undefined;
    return result.account;
  } catch (error) {
    throw toLoginFailure(error);
  }
};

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
): Promise<string> => {
  try {
    const result = await backend.client.request(
      'auth.loginSso',
      { server, idpId, deviceName, action },
      account
    );
    pending = undefined;
    return result.account;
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
): Promise<string> => {
  // Never loaded: the window stops there.
  const back = `http://127.0.0.1/dirac-sso/${crypto.randomUUID()}`;
  let token: string;
  try {
    const { url } = await backend.client.request(
      'auth.ssoUrl',
      { server, redirectUrl: back, idpId, action },
      account
    );
    token = await ssoInApp(url, back);
  } catch (error) {
    if (error instanceof BackendError) throw toLoginFailure(error);
    const unavailable = inAppUnavailable(error);
    if (unavailable !== undefined) {
      throw new LoginFailure(LoginError.InAppUnavailable, undefined, unavailable);
    }
    throw new LoginFailure(LoginError.Cancelled);
  }
  return loginWithToken(backend, account, server, token, deviceName);
};

/** Opens the app once the account that just logged in is ready. */
export const useLoginComplete = (account?: string) => {
  const navigate = useNavigate();
  const backend = useAppBackend();

  useEffect(() => {
    if (!account) return undefined;
    let alive = true;
    waitForAccount(backend, account).then(() => {
      if (!alive) return;
      backend.lastActive = account;
      backend.client.request('accounts.setActive', { account }).catch(() => undefined);
      const afterLoginRedirectUrl = getAfterLoginRedirectPath();
      deleteAfterLoginRedirectPath();
      navigate(afterLoginRedirectUrl ?? getHomePath(), { replace: true });
    });
    return () => {
      alive = false;
    };
  }, [account, backend, navigate]);
};
