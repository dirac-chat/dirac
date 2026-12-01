const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** How much of a head start the tab the user is looking at gets. */
const FOCUS_HEAD_START_MS = 250;
/** How long a tab keeps an event to itself: longer than any tab takes to ask. */
const CLAIM_MS = 5000;

/**
 * Lets one tab out of the tabs the app is open in handle an event. Every tab
 * hears about every event; the tab in front asks first, so it is the one to
 * decide, and the others find the event taken. Resolves to whether this tab
 * is the one.
 */
export const claimNotification = async (
  eventId: string,
  focused: () => boolean = () => document.hasFocus()
): Promise<boolean> => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  // A single tab, or a browser that cannot coordinate tabs: the system
  // notification's tag keeps a second one from piling up.
  if (!locks) return true;

  if (!focused()) await pause(FOCUS_HEAD_START_MS);
  return new Promise<boolean>((resolve) => {
    locks
      .request(`dirac-notification:${eventId}`, { ifAvailable: true }, async (lock) => {
        resolve(lock !== null);
        if (lock) await pause(CLAIM_MS);
      })
      .catch(() => resolve(true));
  });
};
