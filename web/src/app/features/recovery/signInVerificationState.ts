import { deviceVerification, DeviceVerificationState, RecoveryNeed } from './recoveryNeed';

/**
 * The sign-ins that are still to be asked to verify their device, as
 * `{ [account]: deviceId }`. Kept in the page's storage, so that a reload
 * before the user answered asks again, while a session restored on a later
 * start, which was asked already, is not.
 */
const STORAGE_KEY = 'dirac-verify-sign-ins';

type Marks = Record<string, string>;

const readMarks = (): Marks => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    );
  } catch {
    return {};
  }
};

const writeMarks = (marks: Marks) => {
  try {
    if (Object.keys(marks).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(marks));
  } catch {
    /* Without storage the sign-in is not asked; the sidebar still is. */
  }
};

/**
 * A sign-in went through and made a new session of `account` on this
 * device: it is asked to verify the device once its state is known.
 */
export const markSignIn = (account: string, deviceId: string | undefined) => {
  if (!deviceId) return;
  writeMarks({ ...readMarks(), [account]: deviceId });
};

/** Whether this sign-in, the session `deviceId` of `account`, is still to be asked. */
export const signInToAsk = (account: string, deviceId: string): boolean =>
  deviceId !== '' && readMarks()[account] === deviceId;

/** The sign-in was asked, or needs no asking: it is not asked again. */
export const signInAsked = (account: string) => {
  const marks = readMarks();
  if (!(account in marks)) return;
  delete marks[account];
  writeMarks(marks);
};

/**
 * Forgets the mark of `account`, once no sign-in of it is left on this
 * device. One account has one mark at most, the one its latest login set:
 * while a later sign-in of the same user is listed, the mark is that one's,
 * and stays.
 */
export const forgetSignInMark = (account: string) => {
  const marks = readMarks();
  if (!(account in marks)) return;
  delete marks[account];
  writeMarks(marks);
};

export type SignInPrompt = 'verify' | 'unverified' | 'damaged';

/**
 * What a sign-in still to be asked is shown, the dialog the sidebar would
 * open for the same need: `verify` asks for the recovery key or another
 * device, `unverified` offers another device (or the first setup, for an
 * account without an identity), `damaged` the reset. `none` when the device
 * is verified and there is nothing to ask; `undefined` while that is not
 * known yet, for nothing is decided on a state still being read.
 *
 * `settled` is whether `unverified` has held for a while: a new account is
 * unverified until its identity is set up, moments after its first sign-in.
 */
export const signInPrompt = (
  session: DeviceVerificationState | undefined,
  need: RecoveryNeed | undefined,
  settled: boolean
): SignInPrompt | 'none' | undefined => {
  if (!session) return undefined;
  if (need === 'damaged') return 'damaged';
  const verified = deviceVerification(session);
  if (verified === undefined) return undefined;
  if (verified) return 'none';
  if (need === 'verify') return 'verify';
  if (need === 'unverified') return settled ? 'unverified' : undefined;
  return undefined;
};
