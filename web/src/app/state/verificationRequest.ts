import { atom } from 'jotai';
import type { Verification } from '../../backend/protocol.gen';
import { nameInWords } from '../utils/nameInWords';

/**
 * Asks the account's verification to come into view, also one the user
 * closed while it was under way: a tap on its notification, or on the mark
 * beside the account. Each ask is a new object.
 */
export const openVerificationAtom = atom<{ account: string } | undefined>(undefined);

/**
 * The request another device of the account sent to this one that the user
 * has yet to answer: it waits still, or ran out before it was answered.
 */
export const signInRequest = (
  verification: Verification | null | undefined,
  account: string | undefined
): 'waiting' | 'expired' | undefined => {
  if (!verification?.incoming || verification.otherUserId !== account) return undefined;
  if (verification.phase === 'requested') return 'waiting';
  return verification.expired ? 'expired' : undefined;
};

/** What the device that asks is called, as its notification names it. */
export const signInName = (verification: Verification): string =>
  verification.otherDeviceName?.trim() || verification.otherDeviceId || 'Another device';

/** What the notification of a request says: as the app's own does. */
export const signInNotice = (verification: Verification, verifiedHere: boolean) =>
  verifiedHere
    ? {
        title: 'New sign-in to verify',
        body: `${nameInWords(
          signInName(verification)
        )} signed in to your account. If it is you, verify it.`,
      }
    : {
        title: 'Verify this device',
        body: `${nameInWords(signInName(verification))} asks to verify this device.`,
      };
