import { BackendError } from '../../backend/client';

const MAX_DELAY_MS = 30_000;

/** How long before a failed action is tried again; undefined when it is not. */
export const quietRetryDelay = (error: unknown, retries: number): number | undefined => {
  if (!(error instanceof BackendError)) return undefined;
  const status = error.matrix?.status;
  const passing =
    error.code === 'network' ||
    error.code === 'timeout' ||
    (status !== undefined && (status === 408 || status === 429 || status >= 500));
  if (!passing) return undefined;
  const backoff = Math.min(2_000 * 2 ** Math.min(retries, 4), MAX_DELAY_MS);
  return Math.max(backoff, error.matrix?.retryAfterMs ?? 0);
};

/**
 * Runs an action that may be done twice, and runs it again for as long as it
 * fails for a reason that passes: a lost connection, a homeserver that is
 * busy, slow or refuses requests for a while. Rejects only with an error that
 * trying again does not fix.
 */
export const retryQuietly = async <T>(action: () => Promise<T>): Promise<T> => {
  for (let retries = 0; ; retries += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await action();
    } catch (error) {
      const delay = quietRetryDelay(error, retries);
      if (delay === undefined) throw error;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
    }
  }
};

/** Whether an action ended because its account or its page did, not by a refusal. */
export const wasCancelled = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'cancelled';
