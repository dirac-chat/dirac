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
 * request each time, six an hour and one at a return to the app, and none
 * while the app is in the background.
 */
export const CHECK_MS = 10 * 60_000;

/** How long after a check that failed the next one starts. */
export const RETRY_MS = 2 * 60_000;

/**
 * How long after the room opened or was last checked a return to the app
 * checks it at once: switching windows back and forth asks nothing more.
 */
export const RETURN_MS = 2 * 60_000;

type Visibility = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/** When a check is due next, whatever room is on screen then. */
export const dueAfter = (ms: number) => {
  let at = Date.now() + ms;
  const changed = new Set<() => void>();
  return {
    changed,
    get: () => at,
    set: (next: number) => {
      at = next;
      changed.forEach((tell) => tell());
    },
  };
};

/**
 * Calls `check` when it is `due` while the page is visible: `CHECK_MS` after
 * an answer, `RETRY_MS` after a failure, and never while an earlier call is
 * still unanswered. A check that falls due while the page is hidden runs as
 * soon as it shows, and so does one after `RETURN_MS`. Returns what stops it.
 */
export const watchMembership = (
  check: () => Promise<unknown>,
  page: Visibility,
  due: ReturnType<typeof dueAfter>
): (() => void) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  let stopped = false;
  let last = Date.now();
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
      last = Date.now();
      asking = false;
      due.set(last + (answered ? CHECK_MS : RETRY_MS));
    }, Math.max(0, due.get() - Date.now()));
  };
  const turned = () => {
    if (page.visibilityState === 'visible' && !asking && Date.now() - last >= RETURN_MS) {
      due.set(Date.now());
    } else wait();
  };
  wait();
  due.changed.add(wait);
  page.addEventListener('visibilitychange', turned);
  return () => {
    stopped = true;
    clearTimeout(timer);
    due.changed.delete(wait);
    page.removeEventListener('visibilitychange', turned);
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
