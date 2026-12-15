import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { userReportFailure } from './userReport';

const matrix = (errcode: string, status: number) =>
  new BackendError({ code: 'matrix', message: errcode, matrix: { errcode, status } });

test('a failed report of a user says why', () => {
  const unsupported =
    'Your homeserver does not take reports of users. Report one of their messages instead.';
  assert.equal(userReportFailure(matrix('M_UNRECOGNIZED', 404)), unsupported);
  assert.equal(userReportFailure(matrix('M_UNKNOWN', 405)), unsupported);
  assert.equal(
    userReportFailure(matrix('M_NOT_FOUND', 404)),
    'Your homeserver does not know this user.'
  );
  assert.equal(
    userReportFailure(matrix('M_LIMIT_EXCEEDED', 429)),
    'Too many reports at once. Please try again later.'
  );
  assert.equal(
    userReportFailure(matrix('M_FORBIDDEN', 403)),
    'Failed to report user! Please try again.'
  );
  assert.equal(
    userReportFailure(new BackendError({ code: 'network', message: 'lost' })),
    'Failed to report user! Please try again.'
  );
});
