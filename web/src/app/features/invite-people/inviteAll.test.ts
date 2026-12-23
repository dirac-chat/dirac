import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { inviteAll } from './inviteAll';

const refused = (errcode: string, retryAfterMs?: number) =>
  new BackendError({
    code: 'matrix',
    message: errcode === 'M_FORBIDDEN' ? 'Not allowed' : 'Slow down',
    matrix: { errcode, status: 403, retryAfterMs },
  });

test('one after the other; a failure is that person’s alone', async () => {
  const log: string[] = [];
  await inviteAll(
    ['@a:x', '@b:x', '@c:x'],
    async (userId) => {
      log.push(`send ${userId}`);
      await Promise.resolve();
      log.push(`end ${userId}`);
      if (userId === '@b:x') throw refused('M_FORBIDDEN');
    },
    ({ userId, problem }) => log.push(`${userId} ${problem ?? 'invited'}`),
    async () => assert.fail('nothing to wait for')
  );
  assert.deepEqual(log, [
    'send @a:x',
    'end @a:x',
    '@a:x invited',
    'send @b:x',
    'end @b:x',
    '@b:x Not allowed',
    'send @c:x',
    'end @c:x',
    '@c:x invited',
  ]);
});

test('a limit is waited out as long as the homeserver says, then the same one goes again', async () => {
  const waited: number[] = [];
  const sent: string[] = [];
  const told: unknown[] = [];
  const limits = [refused('M_LIMIT_EXCEEDED', 1200), refused('M_LIMIT_EXCEEDED')];
  await inviteAll(
    ['@a:x', '@b:x'],
    async (userId) => {
      sent.push(userId);
      const limit = limits.shift();
      if (limit) throw limit;
    },
    (outcome) => told.push(outcome),
    async (ms) => {
      waited.push(ms);
    }
  );
  assert.deepEqual(waited, [1200, 5000]);
  assert.deepEqual(sent, ['@a:x', '@a:x', '@a:x', '@b:x']);
  assert.deepEqual(told, [{ userId: '@a:x' }, { userId: '@b:x' }]);
});
