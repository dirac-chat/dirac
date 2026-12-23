import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../backend/client';
import { rateLimited } from './rateLimited';

const refusal = (status: number) =>
  new BackendError({
    code: 'matrix',
    message: 'refused',
    matrix: { errcode: 'M_REFUSED', status, retryAfterMs: 1 },
  });

test('one item that cannot be done holds back none, and is named', async () => {
  const done: string[] = [];
  const failures = await rateLimited(['a', 'b', 'c'], async (item) => {
    if (item === 'b') throw refusal(403);
    done.push(item);
  });
  assert.deepEqual(done, ['a', 'c']);
  assert.deepEqual(
    failures.map(({ item, error }) => [item, (error as Error).message]),
    [['b', 'refused']]
  );
});

test('a rate limit is waited out, and names the item once it lasts too long', async () => {
  let tries = 0;
  const later = async () => {
    tries += 1;
    if (tries < 3) throw refusal(429);
  };
  assert.deepEqual(await rateLimited(['a'], later), []);
  assert.equal(tries, 3);
  const never = await rateLimited(['a'], async () => Promise.reject(refusal(429)), 2);
  assert.deepEqual(
    never.map(({ item }) => item),
    ['a']
  );
});
