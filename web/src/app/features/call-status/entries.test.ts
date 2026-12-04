import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RoomCall } from '../../../backend/protocol.gen';
import { callEntries, speakersOf, speakingKeys, speakingUsers } from './entries';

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

test('the call bar names only the speakers its outlines light', () => {
  const call = {
    members: [
      { userId: '@alice:example.org', deviceId: 'PHONE' },
      { userId: '@bob:example.org', deviceId: 'DESK' },
      { userId: '@alice:example.org', deviceId: 'LAPTOP' },
    ],
  } as unknown as RoomCall;
  const speakers = new Set(['@alice:example.org', '@bob:example.org', '@carol:example.org']);
  assert.deepEqual([...speakingUsers(callEntries(call), speakers)], ['@bob:example.org']);
  const status = readFileSync(new URL('./CallStatus.tsx', import.meta.url), 'utf8');
  assert.match(status, /speakingUsers\(callMembers, speakers\)/);
  assert.match(status, /<MemberSpeaking roomId=\{roomId\} speakers=\{speakingNow\} \/>/);
});

test('who speaks is read from every tile, not from the one that changed', () => {
  const isUser = (id: string) => id.startsWith('@');
  const tiles = [
    { speaking: true, label: '@alice:example.org' },
    { speaking: true, label: '@bob:example.org' },
    { speaking: false, label: '@carol:example.org' },
    { speaking: true, label: 'Screen share' },
    { speaking: true, label: null },
  ];
  assert.deepEqual([...speakersOf(tiles, isUser)], ['@alice:example.org', '@bob:example.org']);
  assert.deepEqual([...speakersOf([], isUser)], []);
  // The hook reads all tiles on each change and keeps what it read for the
  // frame it read it from, so a replaced frame starts with no one speaking.
  const hook = readFileSync(new URL('../../hooks/useCallSpeakers.ts', import.meta.url), 'utf8');
  assert.match(hook, /useMutationObserver\(readAll\)/);
  assert.match(
    hook,
    /const readAll = useCallback\(\(\) => \{\s*const tiles = \[\.\.\.\(callEmbed\.document\?\.querySelectorAll/
  );
  assert.match(hook, /speaking\?\.embed === callEmbed \? speaking\.speakers : new Set/);
  assert.doesNotMatch(hook, /mutations\.forEach/);
});
