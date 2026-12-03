import { useEffect } from 'react';
import { useCommand } from '../../backend/hooks';

/**
 * How long after the last check of the room on screen was answered the next
 * one starts. Some homeservers never tell the sync that the account was
 * kicked or banned, so the room would go on looking joined. The backend
 * hides it after a successful check that reads the account's leave or ban,
 * or after two successful checks at least half a minute apart that both find
 * the account out of it (refused, and missing from its list of joined rooms).
 * One or two small requests each time, at most 120 checks an hour, and none
 * while the app is in the background.
 */
export const CHECK_MS = 30_000;

type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/**
 * Calls `check` while the page is visible: `every` ms after the page shows
 * and after each answer, never while an earlier call is still unanswered,
 * and at once when the page becomes visible again. Returns what stops it.
 */
export const watchMembership = (
  check: () => Promise<unknown>,
  page: Visibility,
  every: number = CHECK_MS
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  let stopped = false;
  const visible = () => page.visibilityState === 'visible';
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const later = (next: () => void) => {
    if (!stopped && !asking && timer === undefined && visible()) timer = setTimeout(next, every);
  };
  const run = () => {
    cancel();
    if (stopped || asking || !visible()) return;
    asking = true;
    let answer: Promise<unknown>;
    try {
      answer = check();
    } catch {
      answer = Promise.resolve();
    }
    answer
      .catch(() => undefined)
      .finally(() => {
        asking = false;
        later(run);
      });
  };
  const changed = () => {
    if (visible()) run();
    else cancel();
  };
  later(run);
  page.addEventListener('visibilitychange', changed);
  return () => {
    stopped = true;
    cancel();
    page.removeEventListener('visibilitychange', changed);
  };
};

/** Has the backend check, from time to time, that the account is still in the room on screen. */
export const useCheckMembership = (roomId: string) => {
  const command = useCommand();
  useEffect(
    () =>
      // The room stays as it is when the check fails.
      watchMembership(() => command('room.checkMembership', { roomId }), document),
    [command, roomId]
  );
};
