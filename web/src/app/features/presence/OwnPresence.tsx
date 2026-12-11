import { useEffect } from 'react';
import { useCommand } from '../../../backend/hooks';
import { USER_INPUT } from '../../utils/userAtWindow';
import { usePresenceStream } from '../../hooks/useUserPresence';

const SHOWS_THE_ACCOUNT = {};

/**
 * How often a window tells the backend that the user is at it, at most: the
 * account turns idle ten minutes after the last time it was told.
 */
const IN_USE_EVERY = 60_000;

/**
 * Tells the backend when the user gives input in this window, and when the
 * window is opened or switched to the account in front of the user.
 */
const useInUse = () => {
  const command = useCommand();
  useEffect(() => {
    let last = -Infinity;
    const tell = () => {
      if (document.visibilityState === 'hidden') return;
      const now = performance.now();
      if (now - last < IN_USE_EVERY) return;
      last = now;
      // Not told after all: the next input tells again.
      command('presence.inUse', {}).catch(() => {
        last = -Infinity;
      });
    };
    // A window that starts hidden (the tray) is not the user at it.
    if (document.visibilityState !== 'hidden' && document.hasFocus()) tell();
    const options = { capture: true, passive: true };
    USER_INPUT.forEach((type) => window.addEventListener(type, tell, options));
    // Brought to the front (from the tray, the Android app opened again),
    // which may fire no focus event.
    document.addEventListener('visibilitychange', tell);
    return () => {
      USER_INPUT.forEach((type) => window.removeEventListener(type, tell, options));
      document.removeEventListener('visibilitychange', tell);
    };
  }, [command]);
};

/**
 * Keeps the account's own presence as Discord does: online while the user
 * is at Dirac, idle (Matrix `unavailable`) ten minutes after the last input
 * in a window of the account, and idle too while Dirac runs with no window
 * shown (the tray, a server with no tab open). The backend decides; this
 * window tells it that it shows the account, and when the user is at it.
 * Nothing is told when Dirac stops: the homeserver takes the account
 * offline after its own timeout.
 */
export function OwnPresence() {
  usePresenceStream('ownPresence', SHOWS_THE_ACCOUNT);
  useInUse();
  return null;
}
