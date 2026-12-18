import { BackendError } from '../../../backend/client';

/**
 * After an automatic load of older or newer events failed: how long until it
 * is asked again by itself, doubling with each failure in a row up to the
 * most.
 */
export const LOAD_RETRY_FIRST_MS = 2000;
export const LOAD_RETRY_MOST_MS = 60_000;

/** A load of a timeline's events that failed, and when it may be asked again. */
export type LoadFailure<P> = {
  /** The timeline it was for. */
  params: P;
  /** When it failed (`performance.now()`). */
  at: number;
  /** Not before then by itself; the user scrolling or new rows end it earlier. */
  until: number;
  /** Not before then at all: the homeserver said how long to wait. */
  notBefore: number;
  /** Failures in a row. */
  tries: number;
  /** How many rows the timeline had then. */
  rows: number;
};

export const loadFailure = <P>(
  params: P,
  error: unknown,
  last: LoadFailure<P> | undefined,
  rows: number,
  now: number
): LoadFailure<P> => {
  const tries = (last?.tries ?? 0) + 1;
  const backoff = Math.min(LOAD_RETRY_FIRST_MS * 2 ** (tries - 1), LOAD_RETRY_MOST_MS);
  const asked = error instanceof BackendError ? error.matrix?.retryAfterMs ?? 0 : 0;
  return {
    params,
    at: now,
    until: now + Math.max(backoff, asked),
    notBefore: now + asked,
    tries,
    rows,
  };
};

/**
 * Whether a load that failed (`failure`) waits still, for the timeline of
 * `params` with `rows` rows, the user's last scroll at `scrolledAt`.
 */
export const loadWaiting = <P>(
  failure: LoadFailure<P> | undefined,
  params: P,
  rows: number,
  scrolledAt: number,
  now: number
): boolean => {
  if (!failure || failure.params !== params) return false;
  if (now < failure.notBefore) return true;
  return now < failure.until && scrolledAt < failure.at && rows === failure.rows;
};

/** The longest a browser timer waits; longer ones fire at once. */
export const MOST_TIMER_MS = 2 ** 31 - 1;
