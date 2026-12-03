import test from 'node:test';
import assert from 'node:assert/strict';
import type { IndexState } from '../../../backend/protocol.gen';
import { heldHit, stampHolds, stampKey } from './searchIndex';

const state = (revision: number, session = 'a', extra: Partial<IndexState> = {}): IndexState =>
  ({
    enabled: true,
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
