import test from 'node:test';
import assert from 'node:assert/strict';
import { ListedNotification, NotificationsPage } from '../../../../backend/protocol.gen';
import { ServerList, goesOn, isMessage, withFirstPage, withNextPage } from './serverList';

const row = (ts: number, read = false): ListedNotification => ({
  roomId: '!room:example.org',
  read,
  ts,
  highlight: false,
  event: { event_id: `$${ts}`, type: 'm.room.message' },
});
const page = (times: number[], nextToken?: string, read = false): NotificationsPage => ({
  notifications: times.map((ts) => row(ts, read)),
  nextToken,
});
const times = (list: ServerList) => list.rows.map(({ ts }) => ts);

test('the list goes on page by page and never with a cursor used before', () => {
  const first = withFirstPage(undefined, page([9, 8], 'a'));
  assert.deepEqual([times(first), first.next, goesOn(first)], [[9, 8], 'a', true]);
  const second = withNextPage(first, page([7, 6], 'b'), 'a');
  assert.deepEqual([times(second), second.next], [[9, 8, 7, 6], 'b']);
  const again = withNextPage(second, page([5], 'a'), 'b');
  assert.deepEqual([times(again), again.next, goesOn(again)], [[9, 8, 7, 6, 5], undefined, false]);
});

test('an empty cursor is the end', () => {
  assert.equal(withFirstPage(undefined, page([9], '')).next, undefined);
});

test('a page of what was read long ago is the last one asked for', () => {
  const first = withFirstPage(undefined, page([9, 8], 'a'));
  const second = withNextPage(first, page([7, 6], 'b', true), 'a');
  assert.equal(second.next, 'b');
  assert.equal(goesOn(second), false);
  assert.equal(goesOn(withFirstPage(undefined, page([9], 'a', true))), false);
  assert.equal(goesOn(withFirstPage(undefined, page([], 'a'))), false);
});

test('rows further down stay while the first page is read again, until their page is', () => {
  const read = withNextPage(withFirstPage(undefined, page([9, 8], 'a')), page([7, 6, 5]), 'a');
  const again = withFirstPage(read, page([10, 9, 8], 'c'));
  assert.deepEqual(times(again), [10, 9, 8, 7, 6, 5]);
  // 6 is gone from the page that would have it; what is below it waits for its own.
  const further = withNextPage(again, page([7], 'd'), 'c');
  assert.deepEqual(times(further), [10, 9, 8, 7, 6, 5]);
  assert.deepEqual(times(withNextPage(further, page([5]), 'd')), [10, 9, 8, 7, 5]);
  // A list that does not go on has nothing below.
  assert.deepEqual(times(withFirstPage(read, page([10, 9]))), [10, 9]);
});

test('a page that comes after the list was read again is let go', () => {
  const first = withFirstPage(undefined, page([9, 8], 'a'));
  const again = { ...withFirstPage(first, page([10, 9], 'b')), more: {} };
  assert.deepEqual(withNextPage(again, page([7, 6], 'c'), 'a'), { ...again, more: undefined });
});

test('what changes the room itself is no message', () => {
  assert.equal(isMessage(row(1)), true);
  const invitation = { ...row(1), event: { event_id: '$i', type: 'm.room.member', state_key: '' } };
  assert.equal(isMessage(invitation), false);
  assert.equal(isMessage({ ...row(1), event: null }), false);
});
