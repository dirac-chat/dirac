import { QrLogin, QrLoginFailure, QrLoginPhase } from '../../../backend/protocol.gen';

/** Which of the two devices this is: the one being signed in, or the one that is. */
export type QrSide = 'new' | 'signedIn';

/** How a code passes between the devices, seen from this one. */
export type QrMode = 'show' | 'scan';

/**
 * How this device starts: a phone scans, since the other device is most
 * often a computer, which has no camera to point; anything else shows a
 * code. What the device or the homeserver cannot do is not offered.
 */
export const qrModes = (
  canShow: boolean,
  canScan: boolean,
  phone: boolean
): { first?: QrMode; other?: QrMode } => {
  if (canShow && canScan) {
    return phone ? { first: 'scan', other: 'show' } : { first: 'show', other: 'scan' };
  }
  if (canShow) return { first: 'show' };
  if (canScan) return { first: 'scan' };
  return {};
};

/** Failures after which the scanner stays open: another code may be the right one. */
export const scansOn = (failure: QrLoginFailure | undefined): boolean =>
  failure === 'notACode' || failure === 'sameSide';

const FAILURES: Record<
  Exclude<QrLoginFailure, 'cancelled' | 'other'>,
  string | Record<QrSide, string>
> = {
  expired: 'This was not finished in time. Start again.',
  stopped: 'This took too long, or the other device ended it. Start again.',
  declined: 'The new device was not approved.',
  wrongCheckCode: 'That is not the number your other device shows. Start again.',
  notACode: 'That is not a code for signing in.',
  sameSide: {
    new: 'That code is from a device that is not signed in. Scan one from a device where you are signed in.',
    signedIn: 'That code is from a device that is signed in already.',
  },
  unsupported: 'This homeserver does not offer signing in with a QR code.',
  keysMissing: 'This device does not have the keys to your encrypted messages. Verify it first.',
  network: 'Could not reach the homeserver. Try again.',
};

/** What the user is told of a sign-in that failed; nothing for one they canceled. */
export const qrFailureMessage = (
  side: QrSide,
  failure: QrLoginFailure | undefined,
  message: string | undefined
): string | undefined => {
  if (failure === 'cancelled') return undefined;
  if (failure === undefined || failure === 'other') {
    return message ? `The sign-in did not work: ${message}` : 'The sign-in did not work.';
  }
  const text = FAILURES[failure];
  return typeof text === 'string' ? text : text[side];
};

/**
 * What the backend says of the sign-in this view started: the stream still
 * holds the one before until the new one begins.
 */
export const shownQrLogin = (
  state: QrLogin | null | undefined,
  attempt: string | undefined
): QrLogin | undefined =>
  state && attempt !== undefined && state.attempt === attempt ? state : undefined;

/** Whether the sign-in is past the code: the other device is known. */
export const pastTheCode = (phase: QrLoginPhase | undefined): boolean =>
  phase === 'enterCheckCode' ||
  phase === 'showCheckCode' ||
  phase === 'approve' ||
  phase === 'finishing' ||
  phase === 'done';

/** The two digits as typed: digits only, and no more than two. */
export const checkDigits = (typed: string): string => typed.replace(/\D/g, '').slice(0, 2);
