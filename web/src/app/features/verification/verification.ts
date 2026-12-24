import { BackendError } from '../../../backend/client';
import { DeviceOnly, Verification } from '../../../backend/protocol.gen';
import { nameInWords } from '../../utils/nameInWords';

/** Under way: not done, in full or for the device only, nor canceled. */
export const isLive = (verification: Pick<Verification, 'phase'>): boolean =>
  verification.phase !== 'done' &&
  verification.phase !== 'deviceOnly' &&
  verification.phase !== 'cancelled';

/** What the user can do in a verification. */
export type Action = 'accept' | 'confirm' | 'cancel' | 'mismatch' | 'again' | 'emoji';

const DUE_IN: Partial<Record<Action, Verification['phase'][]>> = {
  accept: ['requested', 'ready'],
  emoji: ['ready'],
  confirm: ['ready', 'compare', 'confirmed'],
};

/**
 * Whether an action is still to be done in this phase: one that failed here
 * may have gone through after all, as the backend sends it again, and the
 * verification went on, or ended, without it.
 */
export const stillDue = (action: Action, phase: Verification['phase']): boolean =>
  DUE_IN[action]?.includes(phase) ?? true;

/**
 * What to tell the user when a verification with another user verified only
 * their device: why the account does not vouch for them, and what to do.
 */
export const deviceOnlyAdvice = (reason: DeviceOnly | undefined): string =>
  reason === 'noUserSigningKey'
    ? 'This device has to be verified first, with another of your devices or your Recovery Key, before it can vouch for other users. Then verify them again.'
    : "Your account's signature on their identity could not be found afterwards. Their identity may have changed during the verification: verify them again.";

/**
 * What a verification with another user verified when the account does not
 * vouch for them: their device, or nothing, as a QR code verifies their
 * identity alone.
 */
export const notVouchedSummary = (other: string, deviceVerified: boolean | undefined): string =>
  deviceVerified
    ? `The device of ${other} is verified, but your account does not vouch for ${other}.`
    : `${other} is not verified: your account does not vouch for ${other}.`;

/** The backend refused the code because this device is not verified itself. */
export const scannerUnverified = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'conflict';

/** What to tell the user about a scanned code that could not be used. */
export const scanFailureText = (error: unknown): string => {
  // The backend's words say what to do instead.
  if (error instanceof BackendError && scannerUnverified(error)) return error.message;
  return error instanceof BackendError && error.code === 'bad_request'
    ? 'That is not the code of this verification.'
    : 'The code could not be used. Try again, or compare emoji instead.';
};

/** What to call the device on the other side. */
export const otherDeviceLabel = (
  verification: Pick<Verification, 'otherDeviceId' | 'otherDeviceName'>
): string => {
  const { otherDeviceId, otherDeviceName } = verification;
  if (otherDeviceName && otherDeviceId) return `${nameInWords(otherDeviceName)} (${otherDeviceId})`;
  return otherDeviceName ?? otherDeviceId ?? 'Your other device';
};
