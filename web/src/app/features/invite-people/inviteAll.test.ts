import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { inviteAll, notInvited } from './inviteAll';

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

/** Invites with every try refused that `limitOf` has a time for. */
const refusing = async (userIds: string[], limitOf: (userId: string) => number | undefined) => {
  const waited: number[] = [];
  const sent: string[] = [];
  const told: unknown[] = [];
  await inviteAll(
    userIds,
    async (userId) => {
      sent.push(userId);
      assert.ok(sent.length < 50, 'it never ends');
      const limit = limitOf(userId);
      if (limit !== undefined) throw refused('M_LIMIT_EXCEEDED', limit || undefined);
    },
    (outcome) => told.push(outcome),
    async (ms) => {
      waited.push(ms);
    }
  );
  return { waited, sent, told };
};

test('a limit that stays is waited for a minute at most, then it is said', async () => {
  const problem = 'Too many invitations in a short time. Try again';
  assert.deepEqual(await refusing(['@a:x', '@b:x'], () => 0), {
    waited: [5000, 5000, 10_000, 20_000],
    sent: ['@a:x', '@a:x', '@a:x', '@a:x', '@a:x', '@b:x'],
    told: [
      { userId: '@a:x', problem: `${problem} later.` },
      { userId: '@b:x', problem: `${problem} later.` },
    ],
  });
});

test('those not invited are named together, each reason once', () => {
  const nameOf = (userId: string) => userId.slice(1, 2).toUpperCase();
  const failed = [
    { userId: '@a:x', problem: 'Not allowed' },
    { userId: '@b:x', problem: 'Not allowed.' },
    { userId: '@c:x', problem: 'Is it you?' },
    { userId: '@d:x', problem: 'Slow down' },
  ];
  assert.equal(
    notInvited(failed, nameOf, 'Pier'),
    'A, B, C and D were not invited to Pier. Not allowed. Is it you? Slow down.'
  );
  assert.equal(notInvited(failed.slice(3), nameOf), 'D was not invited. Slow down.');
});

test('a long limit of one person does not hold back the others', async () => {
  const limitOf = (userId: string) => (userId === '@a:x' ? 300_000 : undefined);
  assert.deepEqual(await refusing(['@a:x', '@b:x'], limitOf), {
    waited: [],
    sent: ['@a:x', '@b:x'],
    told: [
      {
        userId: '@a:x',
        problem: 'Too many invitations in a short time. Try again in 5 minutes.',
      },
      { userId: '@b:x' },
    ],
  });
});
