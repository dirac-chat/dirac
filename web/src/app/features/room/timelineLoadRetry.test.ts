import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import {
  LOAD_RETRY_FIRST_MS,
  LOAD_RETRY_MOST_MS,
  LoadFailure,
  loadFailure,
  loadWaiting,
} from './timelineLoadRetry';

const params = { room: '!a:example.org' };
const refused = new Error('refused');

test('failures in a row wait longer each time, up to the most', () => {
  let failure: LoadFailure<typeof params> | undefined;
  const waits: number[] = [];
  for (let tries = 0; tries < 8; tries += 1) {
    failure = loadFailure(params, refused, failure, 4, 1000);
    waits.push(failure.until - failure.at);
  }
  assert.equal(waits[0], LOAD_RETRY_FIRST_MS);
  assert.equal(waits[1], LOAD_RETRY_FIRST_MS * 2);
  assert.ok(waits.every((wait, index) => index === 0 || wait >= waits[index - 1]));
  assert.equal(waits[7], LOAD_RETRY_MOST_MS);
});

test('a load that failed waits until its time, a scroll or new rows', () => {
  const failure = loadFailure(params, refused, undefined, 4, 1000);
  assert.equal(loadWaiting(failure, params, 4, 0, 1500), true);
  assert.equal(loadWaiting(failure, params, 4, 0, 1000 + LOAD_RETRY_FIRST_MS), false);
  assert.equal(loadWaiting(failure, params, 4, 1200, 1500), false, 'scrolled since');
  assert.equal(loadWaiting(failure, params, 5, 0, 1500), false, 'new rows');
  assert.equal(loadWaiting(failure, { ...params }, 4, 0, 1500), false, 'another timeline');
  assert.equal(loadWaiting(undefined, params, 4, 0, 1500), false);
});

test('a homeserver asking to wait is waited for, scroll or not', () => {
  const limited = new BackendError({
    code: 'matrix',
    message: 'Too many requests',
    matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 90_000 },
  });
  const failure = loadFailure(params, limited, undefined, 4, 1000);
  assert.equal(failure.until - failure.at, 90_000);
  assert.equal(loadWaiting(failure, params, 5, 2000, 50_000), true);
  assert.equal(loadWaiting(failure, params, 4, 0, 91_000), false);
});
