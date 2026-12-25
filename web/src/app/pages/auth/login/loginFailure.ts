import { tryAgainIn } from '../tryAgainIn';

/** What a sign-in failed for. */
export enum LoginError {
  /** The name, the password or the token is not taken. */
  Forbidden = 'forbidden',
  UserDeactivated = 'user_deactivated',
  InvalidRequest = 'invalid_request',
  RateLimited = 'rate_limited',
  AlreadySignedIn = 'already_signed_in',
  /** The homeserver, or this app, cannot do it. */
  UnsupportedServer = 'unsupported_server',
  /** Given up by the user, or it took too long. */
  Cancelled = 'cancelled',
  /** Another that was sent after it opens instead: nothing is said. */
  Replaced = 'replaced',
  /** The app's own window cannot open; the detail says why. */
  InAppUnavailable = 'in_app_unavailable',
  /** The app does not offer the homeserver of a full Matrix ID. */
  ServerNotAllowed = 'server_not_allowed',
  /** The homeserver of a full Matrix ID was not found, or not reached. */
  InvalidServer = 'invalid_server',
  UntrustedCertificate = 'untrusted_certificate',
  NotSecure = 'not_secure',
  Redirected = 'redirected',
  /** The sign-in it was begun for ended meanwhile. */
  Expired = 'expired',
  Unknown = 'unknown',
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

/** What an expired single sign-on attempt tells the user. */
export const EXPIRED_SSO = 'This sign-in ended before the homeserver sent you back. Try again.';
