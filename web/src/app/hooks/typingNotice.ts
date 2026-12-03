/**
 * How long a typing notice keeps the user shown as typing: the backend's
 * notice lasts 4 seconds (matrix-sdk's `TYPING_NOTICE_TIMEOUT`), so one is
 * renewed after 3 seconds of typing, before it runs out. v1.9.3 told the
 * homeserver 5 seconds and renewed after 5.
 */
export const TYPING_RENEW_MS = 3000;
/** After this long without a keystroke, the user is said to have stopped. */
export const TYPING_STOP_MS = 5000;

type Clock = {
  now: () => number;
  later: (run: () => void, ms: number) => void;
};

const realClock: Clock = {
  now: () => Date.now(),
  later: (run, ms) => {
    setTimeout(run, ms);
  },
};

/**
 * Tells the room that the user is typing, at most once per renewal, and that
 * they stopped.
 */
export const typingNotifier = (
  send: (typing: boolean) => void,
  clock: Clock = realClock
): ((typing: boolean) => void) => {
  let sentAt = 0;
  return (typing) => {
    if (typing) {
      if (clock.now() - sentAt < TYPING_RENEW_MS) return;
      send(true);
      const sentTs = clock.now();
      sentAt = sentTs;
      // Servers do not always time the notice out; clear it here if nothing
      // else did.
      clock.later(() => {
        if (sentAt === sentTs) {
          send(false);
          sentAt = 0;
        }
      }, TYPING_STOP_MS);
      return;
    }
    if (clock.now() - sentAt < TYPING_STOP_MS) send(false);
    sentAt = 0;
  };
};
