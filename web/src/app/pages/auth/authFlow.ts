import type { ResumeLogin } from '../../../backend/protocol.gen';
import { createContext, useContext } from 'react';
import type { HashRouterConfig } from '../../hooks/useClientConfig';
import {
  getLoginPath,
  getOriginBaseUrl,
  getRegisterPath,
  getResetPasswordPath,
  withOriginBaseUrl,
} from '../pathUtils';
import { withMoreSearchParams } from './addAccountPath';
import { noteSsoDeparture } from './authHistory';
import { rememberSsoAttempt } from './login/ssoAttempt';

/** An account a login or registration signed in, or switched to. */
export type SignedIn = {
  recovery?: ResumeLogin;
  account: string;
  /** The account was signed in on this device already. */
  switched: boolean;
  /** The extra session such a login made could not be signed out yet. */
  sessionLeft: boolean;
  /** The single sign-on attempt the account came back from, if it did. */
  ssoAttempt?: string;
};

/** Single sign-on in the browser, where the backend does not run it itself. */
export type WebSso = {
  /** The address the homeserver sends the browser back to, with the attempt's ID. */
  returnUrl: (server: string, departure: string, hashRouter?: HashRouterConfig) => string;
  /**
   * The sign-on `departure` is about to go to the provider, for a login on
   * `slot`: false if it may not any more (its attempt ended meanwhile).
   */
  depart: (departure: string, slot: string, server: string) => boolean;
  /** In a window of its own, the page staying as it is, instead of leaving the page. */
  popup: boolean;
};

/**
 * Where the sign-in pages lead, and what they do once an account is in.
 * The sign-in pages are pages of their own when nobody is signed in, and
 * pages of the Add Account dialog over the app when somebody is: their
 * links, single sign-on, the pending account they sign in on and what
 * follows a login differ between the two.
 */
export type AuthFlow = {
  loginPath: (server: string, fill?: Record<string, string>) => string;
  registerPath: (server: string) => string;
  resetPasswordPath: (server: string) => string;
  sso: WebSso;
  /** The pending account the pages sign in on; the shared blank login when unset. */
  pendingSlot?: () => Promise<string>;
  /** The pages are in a dialog whose title names them: they show no heading of their own. */
  inDialog?: boolean;
  /**
   * Opens the account that signed in, in Add Account. Unset on the sign-in
   * pages, which open the app.
   */
  openAccount?: (signedIn: SignedIn) => void;
  /**
   * Gives up what signed in, in Add Account, and has its pages sign in on a
   * pending account anew. Unset on the sign-in pages.
   */
  startOver?: () => void;
};

/** An address of the app, from a path of its router. */
export const appAddress = (path: string, hashRouter?: HashRouterConfig): string =>
  withOriginBaseUrl(getOriginBaseUrl(hashRouter), path);

export const signInPagesFlow: AuthFlow = {
  loginPath: (server, fill) => withMoreSearchParams(getLoginPath(server), fill ?? {}),
  registerPath: getRegisterPath,
  resetPasswordPath: getResetPasswordPath,
  sso: {
    // Back to the login page, which takes the token.
    returnUrl: (server, departure, hashRouter) =>
      appAddress(withMoreSearchParams(getLoginPath(server), { ssoAttempt: departure }), hashRouter),
    depart: (departure, slot, server) => {
      rememberSsoAttempt(slot);
      noteSsoDeparture(departure, server);
      return true;
    },
    popup: false,
  },
};

const AuthFlowContext = createContext<AuthFlow>(signInPagesFlow);

export const AuthFlowProvider = AuthFlowContext.Provider;

export const useAuthFlow = (): AuthFlow => useContext(AuthFlowContext);
