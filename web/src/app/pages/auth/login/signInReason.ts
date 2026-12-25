import {
  EXPIRED_SSO,
  LoginError,
  LoginFailure,
  alreadySignedInMessage,
  certificateRefused,
  notSecure,
  rateLimitedMessage,
  redirected,
  unknownFailureMessage,
} from './loginFailure';

/** What a sign-in failed for, in words, and the field that is about it. */
export type SignInReason = { field: 'username' | 'password'; words: string };

const username = (words: string): SignInReason => ({ field: 'username', words });
const password = (words: string): SignInReason => ({ field: 'password', words });

/** Why a sign-in with a name and a password failed; nothing for one that was given up. */
export const signInReason = (failure: LoginFailure): SignInReason | undefined => {
  switch (failure.errcode) {
    case LoginError.Cancelled:
    case LoginError.Replaced:
      return undefined;
    case LoginError.Forbidden:
      return password('Incorrect username or password.');
    case LoginError.UserDeactivated:
      return password('This account has been deactivated.');
    case LoginError.InvalidRequest:
      return password('Couldn’t sign in. The server rejected part of the request.');
    case LoginError.RateLimited:
      return password(rateLimitedMessage(failure));
    case LoginError.AlreadySignedIn:
      return password(alreadySignedInMessage(failure.detail));
    case LoginError.UnsupportedServer:
      return password(
        'This homeserver doesn’t support simplified sliding sync, which Dirac needs to sign you in.'
      );
    case LoginError.Expired:
      return password(failure.detail ?? unknownFailureMessage());
    case LoginError.ServerNotAllowed:
      return username('This version of Dirac doesn’t allow sign-in with a custom homeserver.');
    case LoginError.InvalidServer:
      return username('Couldn’t find the homeserver for your Matrix ID.');
    case LoginError.UntrustedCertificate:
      return username(certificateRefused);
    case LoginError.NotSecure:
      return username(notSecure);
    case LoginError.Redirected:
      return username(redirected);
    default:
      return password(unknownFailureMessage(failure.detail));
  }
};

/** The same for a token that single sign-on brought back. */
export const tokenReason = (failure: LoginFailure): string | undefined => {
  if (failure.errcode === LoginError.Forbidden) return 'Invalid login token.';
  if (failure.errcode === LoginError.Expired) return EXPIRED_SSO;
  return signInReason(failure)?.words;
};
