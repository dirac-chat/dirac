import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventItem, Membership } from '../../../../backend/protocol.gen';
import { readAsDeleted, roomsLeft } from './removals';
import { ResultStore } from './resultStore';

const lookup =
  (entries: Record<string, Membership>) =>
  (roomId: string): Membership | undefined =>
    entries[roomId];

test('a room missing from the list of rooms for a while is not left: its rows stay', () => {
  const store = new ResultStore('q', 'newest');
  const item = {
    rank: 0,
    event: { event_id: '$1', origin_server_ts: 1, content: {} },
    context: {},
  };
  store.merge([{ roomId: '!a', item: item as never, side: 1 }]);
  // The list of rooms read again: the room missing, its own stream not
  // open yet or still saying joined.
  roomsLeft(['!a'], lookup({}), lookup({})).forEach((roomId) => store.leaveRoom(roomId));
  roomsLeft(['!a'], lookup({}), lookup({ '!a': 'joined' })).forEach((roomId) =>
    store.leaveRoom(roomId)
  );
  // And back.
  roomsLeft(['!a'], lookup({ '!a': 'joined' }), lookup({})).forEach((roomId) =>
    store.leaveRoom(roomId)
  );
  assert.equal(store.size, 1);
});

test('a room is left only when its membership says left or banned', () => {
  assert.deepEqual(roomsLeft(['!a', '!b', '!c'], lookup({ '!a': 'left' }), lookup({})), ['!a']);
  assert.deepEqual(roomsLeft(['!a', '!b'], lookup({}), lookup({ '!b': 'banned' })), ['!b']);
  assert.deepEqual(roomsLeft(['!a'], lookup({ '!a': 'invited' }), lookup({})), []);
});

test('only a read that says redacted is a deletion', () => {
  const as = (t: string) => ({ body: { t } } as unknown as Pick<EventItem, 'body'>);
  assert.equal(readAsDeleted(as('redacted')), true);
  assert.equal(readAsDeleted(as('message')), false);
  assert.equal(readAsDeleted(as('utd')), false);
  // Not found, not loaded, a read that failed.
  assert.equal(readAsDeleted(undefined), false);
});
