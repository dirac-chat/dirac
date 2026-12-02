import { DeviceOnly, Verification } from '../../../backend/protocol.gen';

/** Under way: not done, in full or for the device only, nor cancelled. */
export const isLive = (verification: Pick<Verification, 'phase'>): boolean =>
  verification.phase !== 'done' &&
  verification.phase !== 'deviceOnly' &&
  verification.phase !== 'cancelled';

/**
 * What to tell the user when a verification with another user verified only
 * their device: why the account does not vouch for them, and what to do.
 */
export const deviceOnlyAdvice = (reason: DeviceOnly | undefined): string =>
  reason === 'noUserSigningKey'
    ? 'This device has to be verified first, with another of your devices or your Recovery Key, before it can vouch for other users. Then verify them again.'
    : "Your account's signature on their identity could not be found afterwards. Their identity may have changed during the verification: verify them again.";

/** What to call the device on the other side. */
export const otherDeviceLabel = (
  verification: Pick<Verification, 'otherDeviceId' | 'otherDeviceName'>
): string => {
  const { otherDeviceId, otherDeviceName } = verification;
  if (otherDeviceName && otherDeviceId) return `${otherDeviceName} (${otherDeviceId})`;
  return otherDeviceName ?? otherDeviceId ?? 'Your other device';
};
