import { BackendError } from '../../backend/client';

const sleepForMs = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Runs an action for each item, one after the other. When the homeserver
 * says to slow down, it waits as long as asked, tries the item again, and
 * leaves that much room between the items that follow. One item that cannot
 * be done does not hold back the rest; gives those that failed, and why.
 */
export const rateLimited = async <T>(
  items: T[],
  action: (item: T, index: number) => Promise<unknown>,
  maxRetries = 5
): Promise<{ item: T; error: unknown }[]> => {
  const failures: { item: T; error: unknown }[] = [];
  let interval = 0;

  const perform = async (item: T, index: number, retries: number): Promise<void> => {
    try {
      await action(item, index);
    } catch (error) {
      const limited = error instanceof BackendError && error.matrix?.status === 429;
      if (!limited || retries >= maxRetries) {
        failures.push({ item, error });
        return;
      }
      const wait = error.matrix?.retryAfterMs ?? 3000;
      interval = wait * 1.5;
      await sleepForMs(wait);
      await perform(item, index, retries + 1);
    }
  };

  for (let index = 0; index < items.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await perform(items[index], index, 0);
    if (interval > 0 && index < items.length - 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleepForMs(interval);
    }
  }
  return failures;
};
