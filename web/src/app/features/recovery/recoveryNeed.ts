import { Device, Session } from '../../../backend/protocol.gen';

/** What the account's encryption wants from the user, if anything. */
export type RecoveryNeed = 'damaged' | 'verify' | 'setup' | 'unverified';

export type DeviceVerificationState = Pick<Session, 'verified'> &
  Partial<Pick<Session, 'verificationError'>>;

export const deviceVerification = (session: DeviceVerificationState | undefined) =>
  session?.verificationError ? undefined : session?.verified ?? undefined;

export const verificationCheckDescription = (failed?: boolean) =>
  failed ? 'Could not check this device’s verification.' : 'Checking this device’s verification.';

export const recoveryNeed = (
  session:
    | (DeviceVerificationState &
        Pick<Session, 'recovery'> &
        Partial<Pick<Session, 'identityDamaged'>>)
    | undefined
): RecoveryNeed | undefined => {
  if (!session) return undefined;
  // The homeserver serves an identity that does not validate: neither the
  // recovery key nor another device can verify this one with it, only a
  // reset can.
  if (session.identityDamaged) return 'damaged';
  const verified = deviceVerification(session);
  if (verified === undefined) return undefined;
  if ((session.recovery === 'incomplete' || session.recovery === 'enabled') && !verified)
    return 'verify';
  // Without recovery, a verified device can set it up. One that is not
  // verified has nothing to be verified with.
  if (session.recovery === 'disabled') return verified ? 'setup' : 'unverified';
  return undefined;
};

/**
 * How many other devices of the account could be verified and are not: the
 * sidebar points to them once this device needs nothing itself, as v1.9.3
 * did. A device without encryption keys cannot be verified, and is left out.
 */
export const unverifiedOtherDevices = (
  devices: ReadonlyArray<
    Pick<Device, 'current' | 'hasKeys' | 'verified'> & Partial<Pick<Device, 'verificationError'>>
  >
): number =>
  devices.filter(
    (device) => !device.current && device.hasKeys && deviceVerification(device) === false
  ).length;
