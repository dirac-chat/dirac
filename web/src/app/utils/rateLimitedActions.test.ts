import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../backend/client';
import { rateLimitedActions } from './matrix';

const limited = () =>
  new BackendError({
    code: 'matrix',
    message: 'slow down',
    matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 1 },
  });

test('a rate limit is waited out a few times, then the item counts as failed', async () => {
  let tries = 0;
  const failures = await rateLimitedActions(
    ['!hall'],
    async () => {
      tries += 1;
      throw limited();
    },
    { maxRetryCount: 3 }
  );
  assert.equal(tries, 4);
  assert.deepEqual(
    failures.map((failure) => failure.item),
    ['!hall']
  );
});

test('every failure is reported, not only rate limits', async () => {
  const done: string[] = [];
  const failures = await rateLimitedActions(['!a', '!b', '!c'], async (item) => {
    if (item === '!b') throw new Error('forbidden');
    done.push(item);
  });
  assert.deepEqual(done, ['!a', '!c']);
  assert.deepEqual(
    failures.map((failure) => [failure.item, (failure.error as Error).message]),
    [['!b', 'forbidden']]
  );
});

test('a batch that must stop at the first failure does not go on', async () => {
  const done: string[] = [];
  const failures = await rateLimitedActions(
    ['!a', '!b', '!c'],
    async (item) => {
      if (item === '!b') throw new Error('forbidden');
      done.push(item);
    },
    { stopOnFailure: true }
  );
  assert.deepEqual(done, ['!a']);
  assert.equal(failures.length, 1);
});

test('a limit that lifts lets the item through', async () => {
  let tries = 0;
  const failures = await rateLimitedActions(['!a'], async () => {
    tries += 1;
    if (tries < 3) throw limited();
  });
  assert.equal(tries, 3);
  assert.deepEqual(failures, []);
});

test('a rate limit is waited out for at most a minute, and nothing is waited after the last item', async () => {
  const waits: number[] = [];
  let first = true;
  await rateLimitedActions(
    ['!hall', '!dock'],
    async () => {
      if (first) {
        first = false;
        throw new BackendError({
          code: 'matrix',
          message: 'slow down',
          matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs: 4_000_000_000 },
        });
      }
    },
    {
      sleep: async (ms) => {
        waits.push(ms);
      },
    }
  );
  // The wait before the retry, and the pause before the second item.
  assert.deepEqual(waits, [60_000, 60_000]);
});
