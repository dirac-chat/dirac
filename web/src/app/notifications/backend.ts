import { claimAcrossTabs, type Deliver } from './tabClaims';

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const FOCUS_HEAD_START_MS = 250;
const CLAIM_MS = 5000;

const withLock = async (
  eventId: string,
  deliver: () => ReturnType<Deliver>,
  holdMs: number
): Promise<true | void> => {
  let started = false;
  try {
    if (navigator.locks) {
      return await navigator.locks.request(
        `dirac-notification:${eventId}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return undefined;
          started = true;
          const hold = holdMs ? pause(holdMs) : undefined;
          try {
            return await deliver();
          } finally {
            await hold;
          }
        }
      );
    }
  } catch (error) {
    if (started) throw error;
  }
  return deliver();
};

/** Lets one tab handle an event, preferring the one the user is looking at. */
export const claimNotification = async (eventId: string, deliver: Deliver): Promise<void> => {
  const priority = document.visibilityState === 'hidden' ? 2 : document.hasFocus() ? 0 : 1;
  const claimed = await claimAcrossTabs(eventId, priority, (previous, confirm) =>
    withLock(eventId, () => deliver(previous, confirm), 0)
  );
  if (claimed) return;

  // With no channel, keep the lock long enough for the other tabs to ask.
  // An isolated tab also waits its turn, then attempts delivery itself.
  if (priority) await pause(FOCUS_HEAD_START_MS * priority);
  await withLock(eventId, () => deliver({}, () => undefined), CLAIM_MS);
};
