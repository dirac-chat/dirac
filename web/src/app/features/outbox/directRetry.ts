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
 * or the tries are used up.
 */
export const directRetryDelay = (error: unknown, retries: number): number | undefined => {
  if (!(error instanceof BackendError) || retries >= DIRECT_RETRIES) return undefined;
  const status = error.matrix?.status;
  const passing =
    error.code === 'network' || (status !== undefined && (status === 429 || status >= 500));
  if (!passing) return undefined;
  const backoff = Math.min(FIRST_DELAY_MS * 2 ** retries, MAX_DELAY_MS);
  return Math.max(backoff, error.matrix?.retryAfterMs ?? 0);
};
