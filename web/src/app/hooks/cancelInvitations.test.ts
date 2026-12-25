import assert from 'node:assert/strict';
import test from 'node:test';
import { cancelInvitations } from './cancelInvitations';

const MEMBERS: Record<string, string | undefined> = {
  '@invited:example.org': 'invite',
  '@joined:example.org': 'join',
  '@left:example.org': 'leave',
  '@banned:example.org': 'ban',
  '@asking:example.org': 'knock',
  '@nobody:example.org': undefined,
};
const read = async (userId: string) => {
  const membership = MEMBERS[userId];
  return membership ? { membership } : undefined;
};

test('only an invitation is taken back, and everyone else is left alone and named', async () => {
  const removed: string[] = [];
  const { leftAlone, failures } = await cancelInvitations(
    [...Object.keys(MEMBERS), '@invited:example.org'],
    read,
    async (userId) => removed.push(userId)
  );
  assert.deepEqual(removed, ['@invited:example.org']);
  assert.deepEqual(leftAlone, [
    '@joined:example.org has already joined this room.',
    '@left:example.org has no pending invitation to this room.',
    '@banned:example.org has no pending invitation to this room.',
    '@asking:example.org has no pending invitation to this room.',
    '@nobody:example.org has no pending invitation to this room.',
  ]);
  assert.deepEqual(failures, []);
});

test('nobody is removed whose membership could not be read, and the others still are', async () => {
  const removed: string[] = [];
  const lost = new Error('no connection');
  const { leftAlone, failures } = await cancelInvitations(
    ['@unread:example.org', '@invited:example.org'],
    async (userId) => {
      if (userId === '@unread:example.org') throw lost;
      return read(userId);
    },
    async (userId) => removed.push(userId)
  );
  assert.deepEqual(removed, ['@invited:example.org']);
  assert.deepEqual(leftAlone, []);
  assert.deepEqual(failures, [{ item: '@unread:example.org', error: lost }]);
});
