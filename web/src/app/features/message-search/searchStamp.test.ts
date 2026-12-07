import test from 'node:test';
import assert from 'node:assert/strict';
import type { IndexState } from '../../../backend/protocol.gen';
import { debugCopy, heldHit, stampHolds, stampKey } from './searchIndex';

const state = (revision: number, session = 'a', extra: Partial<IndexState> = {}): IndexState =>
  ({
    enabled: true,
    roomsKnown: true,
    rooms: [],
    withheld: 0,
    stamp: { revision, session },
    ...extra,
  } as unknown as IndexState);

test('a reply holds under the state it was read under, or an older one', () => {
  assert.equal(stampHolds({ revision: 3, session: 'a' }, state(3)), true);
  // The reply came before the state that says so.
  assert.equal(stampHolds({ revision: 4, session: 'a' }, state(3)), true);
});

test('a reply read before what may be shown narrowed, or in another session, does not', () => {
  assert.equal(stampHolds({ revision: 2, session: 'a' }, state(3)), false);
  assert.equal(stampHolds({ revision: 9, session: 'b' }, state(3)), false);
  assert.equal(stampHolds({ revision: 3, session: 'a' }, undefined), false);
});

test('what is kept under a stamp is not kept while the index cannot be read', () => {
  assert.equal(stampKey(state(3)), 'a:3');
  assert.notEqual(stampKey(state(4)), stampKey(state(3)));
  assert.equal(stampKey(state(3, 'a', { unavailable: 'busy' })), undefined);
  assert.equal(stampKey(undefined), undefined);
});

test("a result's own copy counts only while it is read under what holds", () => {
  const hit = { event: { event_id: '$1' }, reactions: [] };
  // Found, under the state of now.
  assert.equal(heldHit({ hit, stamp: { revision: 3, session: 'a' } }, state(3)), hit);
  // Gone from the index: nothing of it is shown.
  assert.equal(heldHit({ stamp: { revision: 3, session: 'a' } }, state(3)), null);
  // Read before its room was withheld: not to be trusted, found or not.
  assert.equal(heldHit({ hit, stamp: { revision: 2, session: 'a' } }, state(3)), undefined);
});

test("a result's debug copy has the message as the index has it now", () => {
  const event = {
    event_id: '$1',
    room_id: '!r:x',
    sender: '@s:x',
    origin_server_ts: 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'the original secret' },
  };
  const selection = {
    roomId: '!r:x',
    roomName: 'Room',
    event,
    item: { rank: 1, context: { before: 'the original secret' }, indexed: { reactions: [] } },
    mainEventId: '$1',
  };
  // Edited between the result being picked and the copy.
  const edited = {
    event: { ...event, content: { msgtype: 'm.text', body: 'as it reads now' } },
    reactions: [],
    debug: {
      rowId: 1,
      searchText: 'as it reads now',
      ftsSearchText: 'as it reads now',
      ftsQuery: '"secret"',
      matched: false,
    },
  };
  const copied = debugCopy(selection, edited, ['secret'], 'secret');
  assert.ok(copied.includes('as it reads now'));
  assert.deepEqual(JSON.parse(copied).indexMatch, edited.debug);
  assert.ok(!copied.includes('the original secret'), copied);
  // Gone from the index since: only its IDs.
  const gone = debugCopy(selection, null, ['secret'], 'secret');
  assert.ok(!gone.includes('the original secret'), gone);
  assert.equal(JSON.parse(gone).event.content, null);
  assert.equal(JSON.parse(gone).indexMatch, null);
  // Unchanged: what the result showed goes with it.
  const same = debugCopy(selection, { event, reactions: [] } as never, ['secret'], 'secret');
  assert.equal(JSON.parse(same).result.context.before, 'the original secret');
});
