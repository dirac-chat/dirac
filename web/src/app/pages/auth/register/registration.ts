import { AskHandler, BackendError } from '../../../../backend/client';
import type {
  LoggedIn,
  RegisterParams,
  Registered,
  UiaAnswer,
  UiaAsk,
} from '../../../../backend/protocol.gen';
import { termsConsent, termsPolicies } from '../../../components/uia/terms';
import { ErrorCode } from '../../../cs-errorcode';
import type { AppBackend } from '../../../state/backend';
import { MadeSession, runOnSlot } from '../addAccountAttempt';
import { CanceledSignIn } from '../canceledSignIn';
import { homeserverWords } from '../homeserverWords';
import {
  LoginError,
  LoginFailure,
  alreadySignedInMessage,
  loggedIn,
  slotToSendOn,
} from '../login/loginUtil';
import { signInReason } from '../login/signInReason';
import { tryAgainIn } from '../tryAgainIn';

const TOKEN = 'm.login.registration_token';
const EMAIL = 'm.login.email.identity';
const TERMS = 'm.login.terms';
const CAPTCHA = 'm.login.recaptcha';

/** Whether the form asks for something: in every flow, in some, or in none. */
export type Need = 'always' | 'sometimes' | undefined;

const needOf = (flows: string[][], stage: string): Need => {
  const having = flows.filter((flow) => flow.includes(stage)).length;
  if (having === 0) return undefined;
  return having === flows.length ? 'always' : 'sometimes';
};

/** What the form asks for besides a name and a password. */
export const formNeeds = (flows: string[][]) => ({
  token: needOf(flows, TOKEN),
  email: needOf(flows, EMAIL),
  terms: needOf(flows, TERMS) !== undefined,
});

/** What the user gave in the form for the homeserver's steps. */
export type GivenUpFront = {
  token?: string;
  email?: string;
  /** The documents accepted, as `termsConsent` names them. */
  terms?: string;
};

/**
 * The steps the user prepared for in the form: the flow of exactly these goes
 * first. A CAPTCHA is not in the form, so one wherever the homeserver has it
 * does not make a flow another one.
 */
export const preparedStages = (flows: string[][], given: GivenUpFront): string[] => [
  ...(given.token ? [TOKEN] : []),
  ...(given.email ? [EMAIL] : []),
  ...(given.terms ? [TERMS] : []),
  ...(flows.some((flow) => flow.includes(CAPTCHA)) ? [CAPTCHA] : []),
];

/** The answer to a step that the form has already, if it has one. */
export const answerFromForm = (
  ask: UiaAsk,
  stage: string,
  given: GivenUpFront,
  language: string
): UiaAnswer | undefined => {
  if (stage === TOKEN && given.token) return { stage, token: given.token };
  // Once the link is mailed, only the user knows when they followed it.
  if (stage === EMAIL && given.email && ask.emailSentTo === undefined) {
    return { stage, sendTo: given.email };
  }
  // Only for the very documents that were accepted.
  if (
    stage === TERMS &&
    given.terms &&
    termsConsent(termsPolicies(ask, language)) === given.terms
  ) {
    return { stage };
  }
  return undefined;
};

/** An account was made: signed in to, or not, as the homeserver decides. */
export type RegisterOutcome = { made: string; login?: LoggedIn };

const sessionOf = (result: Registered): MadeSession | undefined =>
  result.signedIn && !result.switched && result.deviceId
    ? { userId: result.account, deviceId: result.deviceId }
    : undefined;

/** Makes an account on the page's pending account, as signing in does. */
export const register = async (
  backend: AppBackend,
  pageAccount: string,
  params: RegisterParams,
  onAsk: AskHandler
): Promise<RegisterOutcome> => {
  const slot = await slotToSendOn(backend, pageAccount, params.server);
  const result = await runOnSlot(
    backend,
    slot,
    () => backend.client.request('auth.register', params, slot, { onAsk }),
    sessionOf
  );
  const { account, signedIn, switched, deviceId = '' } = result;
  if (!signedIn) return { made: account };
  return {
    made: account,
    login: loggedIn({ account, deviceId, switched, sessionLeft: false }),
  };
};

const NOT_MADE = 'Couldn’t create your account.';

/** Why no account was made, and what of the form is about it. */
export type RegisterProblem = { field?: 'username' | 'password'; words: string };

/** Nothing where the sign-in pages gave the registration up themselves. */
export const registerProblem = (error: unknown): RegisterProblem | undefined => {
  if (error instanceof CanceledSignIn) return undefined;
  if (error instanceof LoginFailure) {
    if (error.errcode === LoginError.Unknown) return { words: NOT_MADE };
    return { words: signInReason(error)?.words ?? NOT_MADE };
  }
  if (!(error instanceof BackendError)) return { words: NOT_MADE };

  const { code, errcode, matrix, message } = error;
  // What the user gives up ends without an error (`useUia`): this ended by itself.
  if (code === 'cancelled') return { words: NOT_MADE };
  if (code === 'conflict') return { words: alreadySignedInMessage(message || undefined) };
  switch (errcode) {
    case ErrorCode.M_USER_IN_USE:
      return { field: 'username', words: 'This username is already taken.' };
    case ErrorCode.M_INVALID_USERNAME:
      return { field: 'username', words: 'This username contains invalid characters.' };
    case ErrorCode.M_EXCLUSIVE:
      return { field: 'username', words: 'This username is reserved.' };
    case ErrorCode.M_WEAK_PASSWORD:
      return { field: 'password', words: message || 'Choose a stronger password.' };
    case ErrorCode.M_PASSWORD_TOO_SHORT:
      return { field: 'password', words: message || 'Choose a longer password.' };
    default:
  }
  if (matrix?.status === 429) {
    return { words: `Too many attempts to register. ${tryAgainIn(matrix.retryAfterMs)}` };
  }
  if (matrix?.status === 403) return { words: 'This homeserver doesn’t allow new accounts.' };
  if (matrix?.status === 400) {
    return { words: 'Couldn’t create your account. The homeserver rejected the sign-up request.' };
  }
  return { words: homeserverWords(error) ?? NOT_MADE };
};
