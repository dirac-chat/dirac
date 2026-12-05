import { BackendError } from '../../../backend/client';

/**
 * How many times a direct upload is tried again by itself. The send queue
 * retries what it holds; a file uploaded straight away is not in it, and in a
 * browser nothing below retries a request.
 */
export const DIRECT_RETRIES = 5;

const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;

/**
 * How long to wait before trying a direct upload again, after it failed with
 * `error` and was already tried again `retries` times; undefined when it is
 * not tried again: the homeserver refused the file, the user cancelled it,
 * or the tries are used up. Nothing was uploaded when the room's encryption
 * was not settled yet (`encryption_pending`): that is tried again for as long
 * as it takes, the file kept, with no limit on the tries.
 */
export const directRetryDelay = (error: unknown, retries: number): number | undefined => {
  if (!(error instanceof BackendError)) return undefined;
  if (error.code === 'encryption_pending') {
    return Math.min(FIRST_DELAY_MS * 2 ** Math.min(retries, 4), MAX_DELAY_MS);
  }
  if (retries >= DIRECT_RETRIES) return undefined;
  const status = error.matrix?.status;
  const passing =
    error.code === 'network' || (status !== undefined && (status === 429 || status >= 500));
  if (!passing) return undefined;
  const backoff = Math.min(FIRST_DELAY_MS * 2 ** retries, MAX_DELAY_MS);
  return Math.max(backoff, error.matrix?.retryAfterMs ?? 0);
};
