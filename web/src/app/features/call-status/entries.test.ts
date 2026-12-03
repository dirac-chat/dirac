import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RoomCall } from '../../../backend/protocol.gen';
import { callEntries, speakingKeys } from './entries';

test('the call bar counts and lists each membership, a user on two devices twice', () => {
  const call = {
    participants: ['@alice:example.org', '@bob:example.org'],
    devices: 3,
    members: [
      { userId: '@alice:example.org', deviceId: 'PHONE', audioOnly: false },
      { userId: '@bob:example.org', deviceId: 'DESK', audioOnly: true },
      { userId: '@alice:example.org', deviceId: 'LAPTOP', audioOnly: false },
    ],
  } as unknown as RoomCall;
  const entries = callEntries(call);
  assert.deepEqual(
    entries.map((entry) => entry.userId),
    ['@alice:example.org', '@bob:example.org', '@alice:example.org']
  );
  assert.equal(new Set(entries.map((entry) => entry.key)).size, 3, 'each has its own key');
  assert.deepEqual(callEntries(undefined), []);
  // The live chip's count and menu, and the avatars beside it, are these
  // entries, not the users.
  const status = readFileSync(new URL('./CallStatus.tsx', import.meta.url), 'utf8');
  assert.match(status, /callEntries\(useRoomCall\(roomId\)\)/);
  assert.doesNotMatch(status, /\.participants/);
  assert.match(status, /count=\{callMembers\.length\}/);
});

test('an account on two devices in the call shows on neither as speaking', () => {
  const call = {
    members: [
      { userId: '@alice:example.org', deviceId: 'PHONE' },
      { userId: '@bob:example.org', deviceId: 'DESK' },
      { userId: '@alice:example.org', deviceId: 'LAPTOP' },
    ],
  } as unknown as RoomCall;
  const entries = callEntries(call);
  const speakers = new Set(['@alice:example.org', '@bob:example.org']);
  assert.deepEqual([...speakingKeys(entries, speakers)], ['@bob:example.org|DESK']);
  assert.deepEqual([...speakingKeys(entries, new Set())], []);
  // The avatars beside the chip light by entry, not by user.
  const glance = readFileSync(new URL('./MemberGlance.tsx', import.meta.url), 'utf8');
  assert.match(glance, /speaking\.has\(key\)/);
  assert.doesNotMatch(glance, /speakers\.has\(/);
});
