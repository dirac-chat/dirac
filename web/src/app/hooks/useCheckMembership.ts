import { useEffect } from 'react';
import { useCommand } from '../../backend/hooks';

/**
 * How long after the last check of the room on screen was answered the next
 * one starts. Some homeservers never tell the sync that the account was
 * kicked or banned. The backend closes such a room as soon as the room
 * list's count of rooms falls, when the sync comes back after losing the
 * homeserver, and when the homeserver refuses something in the room as if
 * the account were not in it; this rare check is the safety net for what all
 * that misses, such as a kick and a join in the same moment. The backend
 * hides the room after a check that finds the account out of it. One small
 * request each time, at most six an hour (120 an hour before 2026-12-20,
 * every 30 seconds), and none while the app is in the background.
 */
export const CHECK_MS = 10 * 60_000;

/**
 * How long after the last answer a page that shows again checks at once:
 * switching windows back and forth asks nothing more.
 */
export const RETURN_MS = 2 * 60_000;

type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/**
 * Calls `check` while the page is visible: `every` ms after the page shows
 * and after each answer, never while an earlier call is still unanswered,
 * and at once when the page becomes visible again if the last answer is
 * older than `RETURN_MS` (or `every`, if shorter). Returns what stops it.
 */
export const watchMembership = (
  check: () => Promise<unknown>,
  page: Visibility,
  every: number = CHECK_MS
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  let stopped = false;
  let answeredAt = Date.now();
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
        answeredAt = Date.now();
        later(run);
      });
  };
  const changed = () => {
    if (!visible()) cancel();
    else if (Date.now() - answeredAt >= Math.min(RETURN_MS, every)) run();
    else later(run);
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
