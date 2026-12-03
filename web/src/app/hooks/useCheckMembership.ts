import { useEffect } from 'react';
import { useCommand } from '../../backend/hooks';

/**
 * How often the room on screen is checked. Some homeservers never tell the
 * sync that the account was kicked or banned, so the room would go on
 * looking joined: with this, the join screen shows within half a minute.
 * One small request each time, 120 an hour, and none while the app is in
 * the background.
 */
export const CHECK_MS = 30_000;

type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/**
 * Calls `check` every `every` ms while the page is visible, and once at once
 * when it becomes visible again. Returns what stops it.
 */
export const watchMembership = (
  check: () => void,
  page: Visibility,
  every: number = CHECK_MS
): (() => void) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    if (timer === undefined) timer = setInterval(check, every);
  };
  const changed = () => {
    if (page.visibilityState === 'visible') {
      check();
      start();
    } else {
      stop();
    }
  };
  if (page.visibilityState === 'visible') start();
  page.addEventListener('visibilitychange', changed);
  return () => {
    stop();
    page.removeEventListener('visibilitychange', changed);
  };
};

/** Has the backend check, from time to time, that the account is still in the room on screen. */
export const useCheckMembership = (roomId: string) => {
  const command = useCommand();
  useEffect(
    () =>
      watchMembership(() => {
        // The room stays as it is when the check fails.
        command('room.checkMembership', { roomId }).catch(() => undefined);
      }, document),
    [command, roomId]
  );
};
