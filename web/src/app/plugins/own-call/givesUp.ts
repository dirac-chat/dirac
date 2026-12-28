/** A timer this late says that the page stood still. */
const LATE_MS = 2_000;

/** How long a page that wakes may take to hear what happened meanwhile. */
const NEWS_MS = 5_000;

/**
 * Has `fail` called once `ms` are over. A page that stood still, as one can off the screen, gets
 * its timers as it wakes and its news a little later: it then waits for those first.
 */
export const givesUpAfter = (
  ms: number,
  fail: () => void,
  after: (ms: number, act: () => void) => void,
  now: () => number = Date.now
): void => {
  const due = now() + ms;
  after(ms, () => {
    if (now() - due > LATE_MS) givesUpAfter(NEWS_MS, fail, after, now);
    else fail();
  });
};
