const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** How much of a head start the tab the user is looking at gets. */
const FOCUS_HEAD_START_MS = 250;
/** How long a tab keeps an event to itself: longer than any tab takes to ask. */
const CLAIM_MS = 5000;

/**
 * Lets one tab handle an event. The focused tab can claim it first, and
 * keeps the claim until delivery finishes and the other tabs have asked.
 */
export const claimNotification = async (
  eventId: string,
  deliver: () => void | Promise<void>,
  focused: () => boolean = () => document.hasFocus()
): Promise<void> => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) {
    await deliver();
    return;
  }
  if (!focused()) await pause(FOCUS_HEAD_START_MS);
  let started = false;
  try {
    await locks.request(`dirac-notification:${eventId}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      started = true;
      const hold = pause(CLAIM_MS);
      try {
        await deliver();
      } finally {
        await hold;
      }
    });
  } catch (error) {
    if (started) throw error;
    await deliver();
  }
};
