import { BackendError } from '../../backend/client';

const MAX_DELAY_MS = 30_000;

/** How often an action is tried again after a failure that may well be final: about a minute. */
export const DOUBTFUL_RETRIES = 5;

/** A proxy's word that the homeserver is busy, slow or away, or the homeserver's own. */
const isAway = (status: number): boolean =>
  status === 408 ||
  status === 429 ||
  (status >= 502 && status <= 504) ||
  (status >= 520 && status <= 524);

/**
 * Whether a refusal names no reason: a proxy's page, which says nothing about
 * the request, looks like this, but so does the odd refusal of a homeserver.
 */
export const isUnexplained = (error: BackendError): boolean =>
  error.matrix?.errcode === 'M_UNKNOWN' && error.matrix.status !== 413;

/** How long before a failed action is tried again; undefined when it is not. */
export const quietRetryDelay = (error: unknown, retries: number): number | undefined => {
  if (!(error instanceof BackendError)) return undefined;
  const status = error.matrix?.status ?? 0;
  const away = error.code === 'network' || error.code === 'timeout' || isAway(status);
  const doubtful = status >= 500 || isUnexplained(error);
  if (!away && !(doubtful && retries < DOUBTFUL_RETRIES)) return undefined;
  const backoff = Math.min(2_000 * 2 ** Math.min(retries, 4), MAX_DELAY_MS);
  return Math.max(backoff, error.matrix?.retryAfterMs ?? 0);
};

/**
 * Runs an action that may be done twice, and runs it again for as long as it
 * fails for a reason that passes: a lost connection, a homeserver that is
 * busy, slow or refuses requests for a while. A failure that may be final is
 * tried again for about a minute. Rejects only with an error that trying
 * again did not fix.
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
