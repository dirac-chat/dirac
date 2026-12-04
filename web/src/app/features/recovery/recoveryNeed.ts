import { Device, Session } from '../../../backend/protocol.gen';

/** What the account's encryption wants from the user, if anything. */
export type RecoveryNeed = 'verify' | 'setup' | 'unverified';

export const recoveryNeed = (
  session: Pick<Session, 'recovery' | 'verified'> | undefined
): RecoveryNeed | undefined => {
  if (!session) return undefined;
  // The account has recovery and this device has not opened it.
  if (session.recovery === 'incomplete') return 'verify';
  // Without recovery, a verified device can set it up. One that is not
  // verified has nothing to be verified with.
  if (session.recovery === 'disabled') return session.verified ? 'setup' : 'unverified';
  return undefined;
};

/**
 * How many other devices of the account could be verified and are not: the
 * sidebar points to them once this device needs nothing itself, as v1.9.3
 * did. A device without encryption keys cannot be verified, and is left out.
 */
export const unverifiedOtherDevices = (
  devices: ReadonlyArray<Pick<Device, 'current' | 'hasKeys' | 'verified'>>
): number =>
  devices.filter((device) => !device.current && device.hasKeys && !device.verified).length;
