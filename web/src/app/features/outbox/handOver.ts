/* eslint-disable no-console */
import { BackendError } from '../../../backend/client';

const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

/**
 * How often an event is handed over again to a backend that is reached and
 * does not answer. Each time takes a minute, and then the user hears of it.
 */
const SILENT_RETRIES = 3;

/**
 * Whether the error leaves open if the backend has what it was given: the
 * connection to it was lost, or no answer came.
 */
export const isUnanswered = (error: unknown): error is BackendError =>
  error instanceof BackendError && (error.code === 'network' || error.code === 'timeout');

/**
 * How long to wait before handing an event over again, after that failed with
 * `error` and was already done again `retries` times; undefined when the error
 * says that the backend does not take it. One that leaves that open does no
 * harm: under the same transaction ID the event is queued once, however often
 * it is handed over.
 */
export const handOverDelay = (error: unknown, retries: number): number | undefined => {
  if (!isUnanswered(error)) return undefined;
  if (error.code === 'timeout' && retries >= SILENT_RETRIES) return undefined;
  return Math.min(FIRST_DELAY_MS * 2 ** Math.min(retries, 5), MAX_DELAY_MS);
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Hands an event over with `give`, for as long as it is `wanted`, again and
 * again while it is not known whether the backend has it. Answers once the
 * backend does, or once it is not wanted any more; the backend may have it
 * then, too.
 */
export const handOver = async (
  give: () => Promise<unknown>,
  wanted: () => boolean,
  wait: (ms: number) => Promise<void> = pause
): Promise<void> => {
  for (let retries = 0; ; retries += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await give();
      return;
    } catch (error) {
      const delay = handOverDelay(error, retries);
      if (delay === undefined) throw error;
      if (!wanted()) return;
      console.warn(`[Outbox] No answer to a message, handing it over again in ${delay} ms:`, error);
      // eslint-disable-next-line no-await-in-loop
      await wait(delay);
      if (!wanted()) return;
    }
  }
};
