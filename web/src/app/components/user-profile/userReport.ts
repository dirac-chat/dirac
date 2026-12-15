import { BackendError } from '../../../backend/client';

/**
 * Why a report of a user failed. A homeserver older than Matrix 1.14 does not
 * know the endpoint (404 M_UNRECOGNIZED, or 404 or 405 without a code); one
 * that does answers 404 M_NOT_FOUND for a user it does not know.
 */
export const userReportFailure = (error: unknown): string => {
  const errcode = error instanceof BackendError ? error.errcode : undefined;
  const status = error instanceof BackendError ? error.matrix?.status : undefined;
  if (errcode === 'M_NOT_FOUND') return 'Your homeserver does not know this user.';
  if (errcode === 'M_UNRECOGNIZED' || status === 404 || status === 405) {
    return 'Your homeserver does not take reports of users. Report one of their messages instead.';
  }
  if (errcode === 'M_LIMIT_EXCEEDED') return 'Too many reports at once. Please try again later.';
  return 'Failed to report user! Please try again.';
};
