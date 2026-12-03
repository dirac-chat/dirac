/**
 * How often a typing notice is renewed while the user types. The backend
 * sends a renewal only when the last one is more than 3 seconds old, and each
 * one keeps the user shown as typing for 4 seconds (matrix-sdk's
 * `TYPING_NOTICE_RESEND_TIMEOUT` and `TYPING_NOTICE_TIMEOUT`); 3.5 seconds
 * passes the first and arrives before the second runs out. v1.9.3 announced
 * 5 seconds and renewed after 5.
 */
export const TYPING_RENEW_MS = 3500;

/**
 * Tells the room that the user is typing, at most once per renewal, and that
 * they stopped. The backend ends a notice that is not renewed for 5 seconds,
 * so the page keeps no timer of its own.
 */
export const typingNotifier = (
  send: (typing: boolean) => void,
  now: () => number = Date.now
): ((typing: boolean) => void) => {
  let sentAt: number | undefined;
  return (typing) => {
    if (typing) {
      const time = now();
      if (sentAt !== undefined && time - sentAt < TYPING_RENEW_MS) return;
      sentAt = time;
      send(true);
      return;
    }
    // Only a notice this page started is ended.
    if (sentAt === undefined) return;
    sentAt = undefined;
    send(false);
  };
};
