import { BackendError } from '../../../backend/client';
import { DOUBTFUL_RETRIES, isUnexplained } from '../../utils/quietRetry';

const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;

/**
 * How long to wait before trying a direct upload again, after it failed with
 * `error` and was already tried again `retries` times; undefined when it is
 * not tried again: the homeserver refused the file, or the user canceled it.
 * The send queue retries what it holds; a file uploaded straight away is not
 * in it. Whatever may pass (a lost connection, a busy homeserver, a room
 * whose encryption is not settled yet) is tried again for as long as it
 * takes, the file kept; a refusal without a reason, which may be a proxy's
 * page, for about a minute.
 */
export const directRetryDelay = (error: unknown, retries: number): number | undefined => {
  if (!(error instanceof BackendError)) return undefined;
  const backoff = Math.min(FIRST_DELAY_MS * 2 ** Math.min(retries, 4), MAX_DELAY_MS);
  if (error.code === 'encryption_pending') return backoff;
  const status = error.matrix?.status;
  const passing =
    error.code === 'network' ||
    (status !== undefined && (status === 408 || status === 429 || status >= 500)) ||
    (isUnexplained(error) && retries < DOUBTFUL_RETRIES);
  if (!passing) return undefined;
  return Math.max(backoff, error.matrix?.retryAfterMs ?? 0);
};
