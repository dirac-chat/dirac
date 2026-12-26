import assert from 'node:assert/strict';
import test from 'node:test';
import { keepCount } from './keptCount';
import { KeyedStore } from './replica';
import type { RoomSummary } from './protocol.gen';

const ROOM = '!a:example.org';
const none = {
  messages: 0,
  notifications: 0,
  mentions: 0,
  muted: false,
  local: false,
  server: { notifications: 0, mentions: 0 },
  markedUnread: false,
  dot: false,
  activity: false,
  listed: 0,
  provisional: true,
};
const mentioned = { ...none, messages: 4, notifications: 1, mentions: 1, dot: true };
const room = (unread: object, more: Partial<RoomSummary> = {}) =>
  ({ roomId: ROOM, name: 'Pier', membership: 'joined', unread, ...more } as RoomSummary);
const uncounted = { ...none, uncounted: true };

test('a count stays until the backend knows it, and all else is taken', () => {
  const store = new KeyedStore<RoomSummary>('k', 'rooms', {}, undefined, 'roomId');
  store.keep = keepCount;
  const snapshot = (row: RoomSummary) => {
    store.enqueue(() => store.applySnapshot({ data: [row], partial: false }));
    store.flush();
    return store.get(ROOM);
  };
  const change = (row: RoomSummary) => {
    store.enqueue(() => store.applyOps([{ op: 'upsert', value: row }]));
    store.flush();
    return store.get(ROOM);
  };
  snapshot(room(mentioned));
  const kept = snapshot(room(uncounted, { name: 'Long Pier' }));
  assert.equal(kept?.name, 'Long Pier');
  assert.equal(kept?.unread.mentions, 1);
  assert.ok(kept?.unread.dot);
  assert.ok(kept?.unread.provisional, 'nothing is read on its say');
  assert.equal(change(room(uncounted))?.unread.mentions, 1, 'and through a change as well');
  // The answer, also when it is that nothing is unread.
  assert.deepEqual(change(room(none))?.unread, none);
});

test('a row that needs no count is taken as it is', () => {
  const muted = room({ ...uncounted, muted: true });
  assert.equal(keepCount(room(mentioned), muted), muted);
  const invited = room(uncounted, { membership: 'invited' });
  assert.equal(keepCount(room(mentioned), invited), invited);
  assert.equal(keepCount(undefined, room(uncounted)).unread.mentions, 0);
});
