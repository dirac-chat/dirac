import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RoomCall } from '../../../backend/protocol.gen';
import { callEntries } from './entries';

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
