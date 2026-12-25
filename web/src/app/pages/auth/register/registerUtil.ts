import { BackendError } from '../../../../backend/client';
import { ErrorCode } from '../../../cs-errorcode';
import { tryAgainIn } from '../tryAgainIn';
import { CanceledSignIn } from '../canceledSignIn';
import { LoginError, LoginFailure, alreadySignedInMessage } from '../login/loginUtil';

export enum RegisterError {
  UserTaken = 'UserTaken',
  UserInvalid = 'UserInvalid',
  UserExclusive = 'UserExclusive',
  PasswordWeak = 'PasswordWeak',
  PasswordShort = 'PasswordShort',
  InvalidRequest = 'InvalidRequest',
  Forbidden = 'Forbidden',
  RateLimited = 'RateLimited',
  AlreadySignedIn = 'AlreadySignedIn',
  /** The sign-in it was sent on ended meanwhile. */
  Expired = 'Expired',
  /** Given up, or another was sent after it: nothing to say. */
  Cancelled = 'Cancelled',
  Unknown = 'Unknown',
}

/** Why a registration did not go through. */
export class RegisterFailure extends Error {
  readonly errcode: RegisterError;

  /** How long the homeserver wants the next attempt to wait, when it says. */
  readonly retryAfterMs?: number;

  constructor(errcode: RegisterError, message?: string, retryAfterMs?: number) {
    super(message ?? errcode);
    this.name = 'RegisterFailure';
    this.errcode = errcode;
    this.retryAfterMs = retryAfterMs;
  }
}

export const toRegisterFailure = (error: unknown): RegisterFailure => {
  if (error instanceof RegisterFailure) return error;
  if (error instanceof CanceledSignIn) return new RegisterFailure(RegisterError.Cancelled);
  if (error instanceof LoginFailure && error.errcode === LoginError.Expired) {
    return new RegisterFailure(RegisterError.Expired, error.detail);
  }
  if (!(error instanceof BackendError)) return new RegisterFailure(RegisterError.Unknown);
  if (error.code === 'conflict') {
    return new RegisterFailure(RegisterError.AlreadySignedIn, error.message);
  }
  const homeserverSaid = error.matrix ? error.message : undefined;
  switch (error.errcode) {
    case ErrorCode.M_USER_IN_USE:
      return new RegisterFailure(RegisterError.UserTaken);
    case ErrorCode.M_INVALID_USERNAME:
      return new RegisterFailure(RegisterError.UserInvalid);
    case ErrorCode.M_EXCLUSIVE:
      return new RegisterFailure(RegisterError.UserExclusive);
    case ErrorCode.M_WEAK_PASSWORD:
      return new RegisterFailure(RegisterError.PasswordWeak, homeserverSaid);
    case ErrorCode.M_PASSWORD_TOO_SHORT:
      return new RegisterFailure(RegisterError.PasswordShort, homeserverSaid);
    default:
  }
  const status = error.matrix?.status;
  if (status === 429) {
    return new RegisterFailure(RegisterError.RateLimited, undefined, error.matrix?.retryAfterMs);
  }
  if (status === 400) return new RegisterFailure(RegisterError.InvalidRequest);
  if (status === 403) return new RegisterFailure(RegisterError.Forbidden);
  return new RegisterFailure(RegisterError.Unknown, error.message);
};

/** What the form says about a failure that is not about one field. */
export const registerFailureMessage = (failure: RegisterFailure): string | undefined => {
  switch (failure.errcode) {
    case RegisterError.RateLimited:
      return `Too many attempts to register. ${tryAgainIn(failure.retryAfterMs)}`;
    case RegisterError.Forbidden:
      return 'This homeserver doesn’t allow new accounts.';
    case RegisterError.InvalidRequest:
      return 'Couldn’t create your account. The homeserver rejected the sign-up request.';
    case RegisterError.AlreadySignedIn:
      return alreadySignedInMessage(
        failure.message !== RegisterError.AlreadySignedIn ? failure.message : undefined
      );
    case RegisterError.Expired:
    case RegisterError.Unknown:
      return failure.message && failure.message !== failure.errcode
        ? failure.message
        : 'Couldn’t create your account.';
    default:
      return undefined;
  }
};
