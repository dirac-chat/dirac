import { BackendError } from '../../../../backend/client';
import { ErrorCode } from '../../../cs-errorcode';
import { CanceledSignIn } from '../canceledSignIn';
import { homeserverWords } from '../homeserverWords';
import { LoginFailure, unknownFailureMessage } from '../login/loginFailure';
import { tryAgainIn } from '../tryAgainIn';

/** Why a password was not reset, and what of the form is about it. */
export type ResetProblem = { field?: 'email' | 'password'; words: string };

const UNCHANGED = 'Your password hasn’t changed.';
const EARLIER = 'An earlier attempt may have changed your password.';
const UNKNOWN: ResetProblem = {
  words:
    'Dirac couldn’t confirm whether your password changed. Try signing in with your new password or reset it again.',
};

/** What fails before the homeserver is told anything. */
const NOT_SENT: ReadonlySet<string> = new Set([
  'certificate',
  'insecure',
  'bad_request',
  'unsupported',
]);

/** How far an attempt came, and what is known of those before it. */
export type ResetAttempt = {
  /** The new password went out with a step's answer, whose outcome did not come. */
  sent: boolean;
  /** Nobody knows whether an earlier attempt for the same account changed the password. */
  doubted: boolean;
};

/** Whether the homeserver may have set the password though the attempt failed. */
export const mayHaveChanged = (error: unknown, sent: boolean): boolean => {
  if (!sent || error instanceof CanceledSignIn || error instanceof LoginFailure) return false;
  if (!(error instanceof BackendError)) return true;
  return error.matrix ? error.matrix.status >= 500 : !NOT_SENT.has(error.code);
};

/** Nothing where the sign-in pages gave the attempt up themselves. */
export const resetProblem = (
  error: unknown,
  { sent, doubted }: ResetAttempt
): ResetProblem | undefined => {
  if (error instanceof CanceledSignIn) return undefined;
  if (error instanceof LoginFailure) return { words: error.detail ?? unknownFailureMessage() };

  const refusal = error instanceof BackendError ? error : undefined;
  const { code, errcode = '', matrix, message } = refusal ?? {};
  // The backend's words for a lost connection and the like say nothing of the password.
  if (refusal && !matrix && message && code !== 'cancelled' && code !== 'internal') {
    return { words: message };
  }
  if (mayHaveChanged(error, sent)) return UNKNOWN;
  if (matrix?.status === 429 || errcode === ErrorCode.M_LIMIT_EXCEEDED) {
    return { words: `Too many password reset attempts. ${tryAgainIn(matrix?.retryAfterMs)}` };
  }

  const said = matrix && homeserverWords({ errcode, message });
  switch (errcode) {
    case ErrorCode.M_THREEPID_NOT_FOUND:
      return { field: 'email', words: 'No account on this homeserver uses this email address.' };
    case ErrorCode.M_THREEPID_AUTH_FAILED:
      return {
        words:
          'Couldn’t verify your email address. Open the link in the latest verification email or request a new link.',
      };
    case ErrorCode.M_BAD_JSON:
      return {
        field: 'email',
        words: 'Your homeserver couldn’t read the request. Check your email address and try again.',
      };
    case ErrorCode.M_WEAK_PASSWORD:
      return { field: 'password', words: said ?? 'Choose a stronger password.' };
    case ErrorCode.M_PASSWORD_TOO_SHORT:
      return { field: 'password', words: said ?? 'Choose a longer password.' };
    case ErrorCode.M_USER_DEACTIVATED:
      return { words: 'This account has been deactivated.' };
    default:
  }
  if (errcode.startsWith('M_THREEPID')) {
    return { field: 'email', words: 'This homeserver doesn’t allow this email address.' };
  }
  if (matrix?.status === 403 || errcode === ErrorCode.M_UNRECOGNIZED) {
    return { words: 'You can’t reset this account’s password by email.' };
  }
  if (doubted) return { words: said ? `${EARLIER} ${said}` : EARLIER };
  return { words: `${UNCHANGED} ${said ?? 'Try again.'}` };
};
