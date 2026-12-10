import type { Session } from './protocol.gen';

/**
 * The session as last read, for display, with whether its verification is
 * being checked again: `resubscribing` while the stream's snapshot may be
 * replaced (a lost message), `rechecking` then or while the backend reads
 * this device's verification again (`verificationChecking`, as after a
 * reconnect).
 */
export type ShownSession = Session & { rechecking: boolean; resubscribing: boolean };

/**
 * The session as last read, whatever its stream's status: a lost message or
 * a reconnect never blanks what is shown, it marks it as being checked again.
 */
export const shownSession = (
  session: Session | undefined,
  streamReady: boolean
): ShownSession | undefined =>
  session && {
    ...session,
    resubscribing: !streamReady,
    rechecking: !streamReady || session.verificationChecking,
  };

/**
 * What is proven now of this device's verification, for every decision that
 * rests on it: while it is being checked again its verification and identity
 * flags are unknown (`verified` undefined), so whatever acts on them waits
 * for the fresh answer. The other details are the last ones read.
 */
export const freshSessionVerification = <S extends ShownSession>(
  shown: S | undefined
): S | undefined => {
  if (!shown || !shown.rechecking) return shown;
  return {
    ...shown,
    verified: undefined,
    verificationError: false,
    // The backend keeps these current itself; only a snapshot that may be
    // replaced leaves them unproven.
    ...(shown.resubscribing && { identityDamaged: false, identityMissing: false }),
  };
};
