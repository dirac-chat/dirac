import test from 'node:test';
import assert from 'node:assert/strict';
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
});
