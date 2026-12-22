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
 * request each time, at most six an hour, and none while the app is in the
 * background.
 */
export const CHECK_MS = 10 * 60_000;

/** How long after a check that failed the next one starts. */
export const RETRY_MS = 2 * 60_000;

type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/** When a check is due next, whatever room is on screen then. */
export const dueAfter = (ms: number) => {
  let at = Date.now() + ms;
  return {
    get: () => at,
    set: (next: number) => {
      at = next;
    },
  };
};

/**
 * Calls `check` when it is `due` while the page is visible: `CHECK_MS` after
 * an answer, `RETRY_MS` after a failure, and never while an earlier call is
 * still unanswered. A check that falls due while the page is hidden runs as
 * soon as it shows. Returns what stops it.
 */
export const watchMembership = (
  check: () => Promise<unknown>,
  page: Visibility,
  due: ReturnType<typeof dueAfter>
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  let stopped = false;
  const wait = () => {
    clearTimeout(timer);
    if (stopped || asking || page.visibilityState !== 'visible') return;
    timer = setTimeout(async () => {
      asking = true;
      // Another room that opens meanwhile does not ask as well.
      due.set(Date.now() + CHECK_MS);
      const answered = await check().then(
        () => true,
        () => false
      );
      due.set(Date.now() + (answered ? CHECK_MS : RETRY_MS));
      asking = false;
      wait();
    }, Math.max(0, due.get() - Date.now()));
  };
  wait();
  page.addEventListener('visibilitychange', wait);
  return () => {
    stopped = true;
    clearTimeout(timer);
    page.removeEventListener('visibilitychange', wait);
  };
};

/** One clock for every room: going from room to room does not put it off. */
const nextCheck = dueAfter(CHECK_MS);

/** Has the backend check, from time to time, that the account is still in the room on screen. */
export const useCheckMembership = (roomId: string) => {
  const command = useCommand();
  useEffect(
    () =>
      // The room stays as it is when the check fails.
      watchMembership(() => command('room.checkMembership', { roomId }), document, nextCheck),
    [command, roomId]
  );
};
