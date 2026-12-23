import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { roomSummary } from '../../../../tests/support/fixtures';
import { chatWith, newChatProblem, newChatRequest } from './chatRequest';

const FINN = '@finn:harbor.example';
const chat = (roomId: string, fields: Partial<RoomSummary> = {}) =>
  roomSummary({ roomId, name: roomId, isDirect: true, directTargets: [FINN], ...fields });

test('the chat there is: joined, marked direct, with the person', () => {
  assert.equal(chatWith([chat('!a')], FINN), '!a');
  assert.equal(chatWith([chat('!a')], '@iris:harbor.example'), undefined);
  const none = [
    chat('!left', { membership: 'left' }),
    chat('!invited', { membership: 'invited' }),
    chat('!room', { isDirect: false }),
    chat('!replaced', { tombstoned: true }),
  ];
  assert.equal(chatWith(none, FINN), undefined);
});

test('of several, the one with them alone, then the one used last', () => {
  const rooms = [
    chat('!group', { directTargets: [FINN, '@iris:harbor.example'], recencyTs: 9 }),
    chat('!old', { recencyTs: 1 }),
    chat('!new', { recencyTs: 5 }),
  ];
  assert.equal(chatWith(rooms, FINN), '!new');
  assert.equal(chatWith(rooms.slice(0, 1), FINN), '!group');
});

test('the request makes a private chat, encrypted when asked for', () => {
  assert.deepEqual(newChatRequest(FINN, true), {
    is_direct: true,
    invite: [FINN],
    visibility: 'private',
    preset: 'trusted_private_chat',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  assert.deepEqual((newChatRequest(FINN, false) as { initial_state: [] }).initial_state, []);
});

test('a limit says how long to wait', () => {
  const limited = (retryAfterMs?: number) =>
    newChatProblem(
      new BackendError({
        code: 'matrix',
        message: 'Too Many Requests',
        matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429, retryAfterMs },
      }),
      'harbor.example'
    );
  assert.equal(limited(180_000), 'harbor.example asks you to wait 3 minutes.');
  assert.equal(limited(20_000), 'harbor.example asks you to wait 20 seconds.');
  assert.equal(limited(), 'harbor.example asks you to wait a moment.');
  assert.equal(newChatProblem(new Error('Not allowed'), 'harbor.example'), 'Not allowed');
});
