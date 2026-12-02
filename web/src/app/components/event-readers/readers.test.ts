import assert from 'node:assert/strict';
import test from 'node:test';
import { EventItem, TimelineItem } from '../../../backend/protocol.gen';
import { readersOf } from './readers';

const event = (id: string, readers: string[] = []): TimelineItem & EventItem => ({
  kind: 'event',
  id,
  eventId: `$${id}`,
  sender: '@ada:example.org',
  ts: 0,
  isOwn: false,
  editable: false,
  edited: false,
  canReply: true,
  highlighted: false,
  body: { t: 'message', eventType: 'm.room.message', content: { msgtype: 'm.text', body: id } },
  reactions: [],
  receipts: readers.map((userId) => ({ userId })),
});

test('an event is seen by everyone who read it or anything after it', () => {
  const first = event('first', ['@bea:example.org']);
  const items: TimelineItem[] = [
    first,
    { kind: 'virtual', id: 'marker', v: { t: 'readMarker' } },
    event('second', ['@cy:example.org']),
    event('third', ['@dee:example.org', '@eve:example.org']),
  ];
  assert.deepEqual(readersOf(items, first), [
    '@dee:example.org',
    '@eve:example.org',
    '@cy:example.org',
    '@bea:example.org',
  ]);
});

test('readers of an earlier event only are left out', () => {
  const second = event('second', ['@cy:example.org']);
  const items = [event('first', ['@bea:example.org']), second, event('third')];
  assert.deepEqual(readersOf(items, second), ['@cy:example.org']);
});

test('an event the timeline no longer holds keeps its own readers', () => {
  const gone = event('gone', ['@bea:example.org']);
  assert.deepEqual(readersOf([event('other', ['@cy:example.org'])], gone), ['@bea:example.org']);
});
