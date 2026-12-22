import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimelineItem } from '../../../backend/protocol.gen';
import { OWN_READ_MS, OwnReads, onlyOwnSince } from './ownReads';

const event = (eventId: string | undefined, isOwn: boolean) =>
  ({ kind: 'event', id: eventId ?? 'sending', eventId, isOwn } as TimelineItem);
const day = { kind: 'virtual', id: 'day' } as TimelineItem;
const readUpTo = (id: string) => (eventId: string) => eventId === id;

test('only messages of the user themselves came since the last read', () => {
  const items = [event('$a', false), event('$b', true), day, event('$c', true)];
  assert.equal(onlyOwnSince(items, readUpTo('$a')), true);
  assert.equal(onlyOwnSince([...items, event(undefined, true)], readUpTo('$a')), true);
  assert.equal(onlyOwnSince(items, readUpTo('$b')), true);
  // Nothing came, someone else's did, or what the room is read up to is
  // not known here.
  assert.equal(onlyOwnSince(items, readUpTo('$c')), false);
  assert.equal(onlyOwnSince([...items, event('$d', false)], readUpTo('$a')), false);
  assert.equal(onlyOwnSince([event('$d', false), event('$e', true)], readUpTo('$a')), false);
  assert.equal(onlyOwnSince(items, readUpTo('$z')), false);
  assert.equal(onlyOwnSince([], readUpTo('$a')), false);
});

test('the reads of ten messages sent in a row make one request', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const reads = new OwnReads((target) => sent.push(target));
  for (let index = 0; index < 10; index += 1) {
    reads.wait(`$${index}`);
    t.mock.timers.tick(3000);
  }
  assert.deepEqual(sent, []);
  // Leaving the room.
  reads.flush();
  assert.deepEqual(sent, ['$9']);
  reads.flush();
  t.mock.timers.tick(OWN_READ_MS);
  assert.deepEqual(sent, ['$9']);
});

test('a read waits no longer than a while, and goes with one that covers it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [];
  const reads = new OwnReads((target) => sent.push(target));
  reads.wait('$a');
  t.mock.timers.tick(OWN_READ_MS - 1);
  reads.wait('$b');
  t.mock.timers.tick(1);
  assert.deepEqual(sent, ['$b']);
  reads.wait('$c');
  reads.covered();
  t.mock.timers.tick(OWN_READ_MS);
  reads.flush();
  assert.deepEqual(sent, ['$b']);
});
