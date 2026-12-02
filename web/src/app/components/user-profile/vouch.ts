import type { UserVerification } from '../../../backend/protocol.gen';
import type { StreamStatus } from '../../../backend/replica';

/**
 * What the profile shows of whether the account vouches for a user: nothing
 * for a user without an identity, and "verified" only while the stream that
 * says so is live. A stream that ended, as when its refresh failed, may hold a
 * "verified" the account took back since.
 */
export const vouchShown = (
  state: UserVerification | undefined,
  status: StreamStatus
): 'verified' | 'unverified' | undefined => {
  if (!state?.hasIdentity) return undefined;
  return state.verified && status === 'ready' ? 'verified' : 'unverified';
};
