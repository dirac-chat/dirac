import test from 'node:test';
import assert from 'node:assert/strict';
import { markAsReadFailure, markAsReadFromMenu, markRoomsRead, roomSetKey } from './markRoomsRead';

test('the rooms that could not be marked are the ones reported', async () => {
  const marked: string[] = [];
  const failed = await markRoomsRead(
    ['!a:example.org', '!b:example.org', '!c:example.org'],
    (id) => {
      if (id === '!b:example.org') return Promise.reject(new Error('rate limited'));
      marked.push(id);
      return Promise.resolve();
    }
  );
  assert.deepEqual(failed, ['!b:example.org']);
  assert.deepEqual(marked, ['!a:example.org', '!c:example.org']);
});

test('a room that fails before it is sent is reported too', async () => {
  const failed = await markRoomsRead(['!a:example.org'], () => {
    throw new Error('no such room');
  });
  assert.deepEqual(failed, ['!a:example.org']);
});

test('nothing to mark is no failure', async () => {
  assert.deepEqual(await markRoomsRead([], () => Promise.reject(new Error('unused'))), []);
});

test('only so many rooms are marked at once', async () => {
  const rooms = Array.from({ length: 10 }, (_, i) => `!${i}:example.org`);
  let running = 0;
  let most = 0;
  const failed = await markRoomsRead(
    rooms,
    async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
      running -= 1;
    },
    3
  );
  assert.deepEqual(failed, []);
  assert.equal(most, 3);
});

test('a set of rooms is one operation in any order', () => {
  assert.equal(roomSetKey(['!b:x', '!a:x']), roomSetKey(['!a:x', '!b:x']));
  assert.notEqual(roomSetKey(['!a:x']), roomSetKey(['!a:x', '!b:x']));
});

test('the message says how many rooms stayed unread', () => {
  assert.equal(markAsReadFailure(1, 1), 'Could not mark the room as read.');
  assert.equal(markAsReadFailure(4, 4), 'Could not mark the rooms as read.');
  assert.equal(markAsReadFailure(2, 9), 'Could not mark 2 of 9 rooms as read.');
});

test('the menu closes synchronously before the request starts', () => {
  const calls: string[] = [];
  markAsReadFromMenu(
    false,
    () => calls.push('close'),
    () => calls.push('mark')
  );
  assert.deepEqual(calls, ['close', 'mark']);
});

test('a disabled menu stays open and sends nothing', () => {
  const calls: string[] = [];
  markAsReadFromMenu(
    true,
    () => calls.push('close'),
    () => calls.push('mark')
  );
  assert.deepEqual(calls, []);
});
