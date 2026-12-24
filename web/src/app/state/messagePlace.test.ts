import test from 'node:test';
import assert from 'node:assert/strict';
import type { JsonValue } from '../../backend/protocol.gen';
import { threadOfMessage } from './messagePlace';
import { tapDestination } from './notificationTap';

const event = (relation?: JsonValue, type = 'm.room.message'): JsonValue => ({
  type,
  content: { body: 'words', ...(relation ? { 'm.relates_to': relation } : {}) },
});

const events: Record<string, JsonValue> = {
  $plain: event(),
  $answer: event({ 'm.in_reply_to': { event_id: '$plain' } }),
  $threaded: event({ rel_type: 'm.thread', event_id: '$root', is_falling_back: true }),
  $sealed: event({ rel_type: 'm.thread', event_id: '$root' }, 'm.room.encrypted'),
  $edit: event({ rel_type: 'm.replace', event_id: '$threaded' }),
  $plainEdit: event({ rel_type: 'm.replace', event_id: '$plain' }),
  $loop: event({ rel_type: 'm.replace', event_id: '$loop' }),
  $odd: event({ rel_type: 'm.thread', event_id: 7 }),
  $empty: null,
};

const read = async (id: string) => {
  if (!(id in events)) throw new Error('no such event');
  return events[id];
};

test('a message leads to its thread, and an edit to that of the message it edits', async () => {
  const found = await Promise.all(
    ['$threaded', '$sealed', '$edit'].map((id) => threadOfMessage(read, id))
  );
  assert.deepEqual(found, ['$root', '$root', '$root']);
});

test('what is in no thread, or is not known, leads to the room', async () => {
  const ids = ['$plain', '$answer', '$plainEdit', '$loop', '$odd', '$empty', '$unknown'];
  const found = await Promise.all(ids.map((id) => threadOfMessage(read, id)));
  assert.deepEqual(
    found,
    ids.map(() => undefined)
  );
});

test('a thread that is not found in time holds up nothing', async () => {
  const never = new Promise<JsonValue>(() => {});
  assert.equal(await threadOfMessage(() => never, '$slow', 5), undefined);
});

test('a tap on a room notification leads to its message, while that is known', () => {
  const tap = { account: '@a:example.org', opens: 'room', roomId: '!r:example.org' } as const;
  assert.deepEqual(tapDestination({ ...tap, eventId: '$e' }), {
    kind: 'message',
    roomId: '!r:example.org',
    eventId: '$e',
  });
  assert.deepEqual(tapDestination(tap), { kind: 'room', roomId: '!r:example.org' });
});
