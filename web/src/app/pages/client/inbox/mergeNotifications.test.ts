import assert from 'node:assert/strict';
import test from 'node:test';
import { ListedNotification } from '../../../../backend/protocol.gen';
import {
  checkedRows,
  groupKeys,
  markReadSince,
  mergeNotifications,
  notifiedSource,
  sourceKey,
  withoutIgnored,
  withoutUnchecked,
} from './mergeNotifications';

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
  event: {
    event_id: eventId,
    type: 'm.room.message',
    sender: '@a:example.org',
    origin_server_ts: ts,
    content,
  },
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
    sent: 30,
  });
  const readNow = new Set([sourceKey(notifiedSource(row('$a', 10))!)]);
  const server = markReadSince([row('$a', 10), reply], readNow);
  const merged = mergeNotifications(server, [row('$a', 10)], false);
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$r']
  );
});

test('a homeserver row shows only once checked against its room as it is now', () => {
  const room = '!room:example.org';
  const server = [row('$a', 10), row('$b', 20)];
  const key = (eventId: string) => sourceKey({ roomId: room, eventId });
  const shown = (answer: Parameters<typeof checkedRows>[1], revision: number) => {
    const { read, unchecked } = checkedRows(server, answer, new Map([[room, revision]]));
    return markReadSince(withoutUnchecked(server, unchecked), read);
  };
  const ids = (rows: ListedNotification[]) =>
    rows.map((n) => (n.event as { event_id: string }).event_id);
  // Nothing answered yet: neither shows.
  const unanswered = checkedRows(server, undefined, new Map([[room, 1]]));
  assert.deepEqual([...unanswered.unchecked].sort(), [key('$a'), key('$b')]);
  assert.deepEqual(unanswered.read.size, 0);
  assert.deepEqual(mergeNotifications(shown(undefined, 1), [], false), []);
  // Answered for the room as it is: what it says.
  const answer = {
    asked: new Set([key('$a'), key('$b')]),
    readNow: new Set([key('$a')]),
    listedAt: new Map([[room, 1]]),
  };
  assert.deepEqual([...checkedRows(server, answer, new Map([[room, 1]])).read], [key('$a')]);
  assert.deepEqual(ids(mergeNotifications(shown(answer, 1), [], false)), ['$b']);
  // A message read since is listed from neither list.
  assert.deepEqual(ids(mergeNotifications(shown(answer, 1), [row('$a', 10)], false)), ['$b']);
  // The room changed since the answer (a new message, a receipt): the rows
  // stay as the answer left them while they are asked again, only marked
  // stale; neither comes back nor leaves before the next answer.
  const moved = checkedRows(server, answer, new Map([[room, 2]]));
  assert.equal(moved.unchecked.size, 0);
  assert.deepEqual([...moved.stale].sort(), [key('$a'), key('$b')]);
  assert.deepEqual(ids(mergeNotifications(shown(answer, 2), [], false)), ['$b']);
  // The next answer says $b was read (or redacted) since: only now it goes.
  const again = {
    asked: new Set([key('$a'), key('$b')]),
    readNow: new Set([key('$a'), key('$b')]),
    listedAt: new Map([[room, 2]]),
  };
  assert.deepEqual(mergeNotifications(shown(again, 2), [], false), []);
});

test("an unchecked homeserver row leaves this device's current row of the message listed", () => {
  // The homeserver's list came back with a row not asked about yet, while
  // this device's own list, current for the room, already has the message:
  // it stays listed instead of going and coming back.
  const server = [row('$a', 10)];
  const { read, unchecked } = checkedRows(server, undefined, new Map([['!room:example.org', 1]]));
  const merged = mergeNotifications(
    markReadSince(withoutUnchecked(server, unchecked), read),
    [row('$a', 10)],
    false
  );
  assert.deepEqual(
    merged.map((n) => (n.event as { event_id: string }).event_id),
    ['$a']
  );
});

test('a group keeps its key while rows come, go and move around it', () => {
  const first = groupKeys(
    [
      { roomId: '!a', eventIds: ['$a2', '$a1'] },
      { roomId: '!b', eventIds: ['$b1'] },
      { roomId: '!a', eventIds: ['$a0'] },
    ],
    new Map()
  );
  assert.deepEqual(first.keys, ['!a', '!b', '!a $a0']);
  // A new message in !b heads the list: its old group keeps its key, the
  // new one above gets its own, and !a's groups keep theirs.
  const second = groupKeys(
    [
      { roomId: '!b', eventIds: ['$b2'] },
      { roomId: '!a', eventIds: ['$a2', '$a1'] },
      { roomId: '!b', eventIds: ['$b1'] },
      { roomId: '!a', eventIds: ['$a0'] },
    ],
    first.byRow
  );
  assert.deepEqual(second.keys, ['!b $b2', '!a', '!b', '!a $a0']);
  // A newer message joins the head of a group: same key.
  const third = groupKeys(
    [
      { roomId: '!a', eventIds: ['$a3', '$a2', '$a1'] },
      { roomId: '!b', eventIds: ['$b1'] },
    ],
    first.byRow
  );
  assert.deepEqual(third.keys, ['!a', '!b']);
  // Keys are unique even when two groups could inherit the same one.
  const fourth = groupKeys([{ roomId: '!a', eventIds: ['$a1', '$a0'] }], first.byRow);
  assert.deepEqual(fourth.keys, ['!a']);
});

test('rows of a sender the account ignores leave, whoever listed them', () => {
  const ignoredRow = {
    ...row('$b', 20),
    event: { event_id: '$b', type: 'm.room.message', sender: '@b:example.org', content: {} },
  };
  const rows = [row('$a', 10), ignoredRow];
  assert.deepEqual(
    withoutIgnored(rows, new Set(['@b:example.org'])).map((r) => r.ts),
    [10]
  );
  assert.equal(withoutIgnored(rows, new Set()), rows);
});

test('a row showing the message an edit changed is asked about as the edit', () => {
  const edited = { ...row('$message', 10), notifiedEventId: '$edit' };
  assert.deepEqual(notifiedSource(edited), {
    roomId: '!room:example.org',
    eventId: '$edit',
    threadRootId: undefined,
    // The row has the message's time, not the edit's.
    sent: undefined,
  });
  // The message itself read does not take the row of its edit with it.
  const answer = {
    asked: new Set([sourceKey(notifiedSource(edited)!)]),
    readNow: new Set(['!room:example.org $message']),
    listedAt: new Map([['!room:example.org', 1]]),
  };
  const { read } = checkedRows([edited], answer, new Map([['!room:example.org', 1]]));
  assert.equal(markReadSince([edited], read)[0].read, false);
});
