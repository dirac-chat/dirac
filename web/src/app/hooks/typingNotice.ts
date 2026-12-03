/**
 * How often a typing notice is renewed while the user types. The backend
 * sends a renewal only when the last one is more than 3 seconds old, and each
 * one keeps the user shown as typing for 4 seconds (matrix-sdk's
 * `TYPING_NOTICE_RESEND_TIMEOUT` and `TYPING_NOTICE_TIMEOUT`); 3.5 seconds
 * passes the first and arrives before the second runs out. v1.9.3 announced
 * 5 seconds and renewed after 5.
 */
export const TYPING_RENEW_MS = 3500;

/** The clock and timer a notifier runs on; tests pass fake ones. */
export type TypingClock = {
  setTimeout: (run: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
};

const realClock: TypingClock = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type TypingNotifier = {
  /** A key was typed (`true`), or the user stopped: sent, emptied. */
  (typing: boolean): void;
  /** Stops renewing, without telling the room; the backend ends the notice. */
  dispose(): void;
};

/**
 * Tells the room that the user is typing and that they stopped. The first key
 * is announced at once; after that a timer renews the notice every
 * `TYPING_RENEW_MS` for as long as a key came since the last one, whatever
 * the gap between keys. When none came, renewing stops, and the backend ends
 * the notice 5 seconds after the last one.
 */
export const typingNotifier = (
  send: (typing: boolean) => void,
  clock: TypingClock = realClock
): TypingNotifier => {
  /** A start went out and no stop after it. */
  let shown = false;
  /** A key came since the last start went out. */
  let keyed = false;
  let timer: unknown;

  const stopRenewing = () => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
  };
  function announce() {
    keyed = false;
    shown = true;
    send(true);
    timer = clock.setTimeout(() => {
      timer = undefined;
      if (keyed) announce();
    }, TYPING_RENEW_MS);
  }

  const notice = ((typing: boolean) => {
    if (typing) {
      keyed = true;
      if (timer === undefined) announce();
      return;
    }
    stopRenewing();
    // Only a notice this page started is ended.
    if (!shown) return;
    shown = false;
    send(false);
  }) as TypingNotifier;
  notice.dispose = stopRenewing;
  return notice;
};
