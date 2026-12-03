import { usePresenceStream } from '../../hooks/useUserPresence';

const SHOWS_THE_ACCOUNT = {};

/**
 * Tells the backend a window shows the account. The account is online for
 * as long as one does, hidden or minimized too, and the account syncs, as
 * Dirac 1.9 showed it for as long as it ran. Nothing is told when the last
 * window closes: the homeserver takes the account offline after its own
 * timeout.
 */
export function OwnPresence() {
  usePresenceStream('ownPresence', SHOWS_THE_ACCOUNT);
  return null;
}
