import { Session } from '../../../backend/protocol.gen';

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
