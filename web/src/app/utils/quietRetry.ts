import { BackendError } from '../../backend/client';

/** How often an action is tried again after a failure that may well be final: about a minute. */
export const DOUBTFUL_RETRIES = 5;

/**
 * Whether a refusal names no reason: a proxy's page, which says nothing about
 * the request, looks like this, but so does the odd refusal of a homeserver.
 */
export const isUnexplained = (error: BackendError): boolean =>
  error.matrix?.errcode === 'M_UNKNOWN' && error.matrix.status !== 413;

/** Whether an action ended because its account or its page did, not by a refusal. */
export const wasCancelled = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'cancelled';
