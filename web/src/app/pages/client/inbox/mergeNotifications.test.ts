import assert from 'node:assert/strict';
import test from 'node:test';
import { ListedNotification } from '../../../../backend/protocol.gen';
import { markReadSince, mergeNotifications, notifiedSource, sourceKey } from './mergeNotifications';

const row = (
  eventId: string,
  ts: number,
  highlight = false,
  content: Record<string, unknown> = { body: 'hi' }
): ListedNotification => ({
  roomId: '!room:example.org',
  read: false,
  ts,
  highlight,
  event: { event_id: eventId, type: 'm.room.message', sender: '@a:example.org', content },
});

test('local matches join the homeserver rows, each message once, newest first', () => {
  const server = [row('$b', 20), row('$a', 10)];
  const local = [row('$a', 10), row('$c', 30), row('$d', 5)];
  const merged = mergeNotifications(server, local, false);
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$c', '$b', '$a', '$d']
  );
});

test('an edit the homeserver listed stands for the message it edits', () => {
  const edit = row('$edit', 40, false, {
    body: '* hi',
    'm.relates_to': { rel_type: 'm.replace', event_id: '$a' },
  });
  const merged = mergeNotifications([edit], [row('$a', 10)], false);
  assert.equal(merged.length, 1);
});

test('only the local matches that ping are highlights', () => {
  const merged = mergeNotifications([], [row('$a', 10), row('$b', 20, true)], true);
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$b']
  );
});

test('the homeserver naming one message twice gives one row, its newest', () => {
  const original = row('$a', 10);
  const edit = row('$edit', 40, false, {
    body: '* hi',
    'm.relates_to': { rel_type: 'm.replace', event_id: '$a' },
  });
  const merged = mergeNotifications([edit, original], [original], false);
  assert.deepEqual(merged, [edit]);
  assert.equal(mergeNotifications([original, original], [], false).length, 1);
});

test('a message the homeserver says was read is listed from neither list', () => {
  const read = { ...row('$a', 10), read: true };
  const merged = mergeNotifications([read, row('$b', 20)], [row('$a', 10), row('$c', 5)], false);
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$b', '$c']
  );
});

test('a row read since the homeserver listed it goes, with its message', () => {
  const reply = row('$r', 30, false, {
    body: 'about that',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  });
  assert.deepEqual(notifiedSource(reply), {
    roomId: '!room:example.org',
    eventId: '$r',
    threadRootId: '$root',
  });
  const readNow = new Set([sourceKey(notifiedSource(row('$a', 10))!)]);
  const server = markReadSince([row('$a', 10), reply], readNow);
  const merged = mergeNotifications(server, [row('$a', 10)], false);
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$r']
  );
});
