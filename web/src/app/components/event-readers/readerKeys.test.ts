import assert from 'node:assert/strict';
import test from 'node:test';
import { EventItem, TimelineItem } from '../../../backend/protocol.gen';
import { readersFocus, receiptKey } from './readerKeys';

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

test('the readers are asked again when a receipt moves, and not for other changes', () => {
  const before = receiptKey([event('first', ['@bea:example.org']), event('second')]);
  const moved = receiptKey([event('first'), event('second', ['@bea:example.org'])]);
  const edited = receiptKey([
    event('first', ['@bea:example.org']),
    { ...event('second'), edited: true },
  ]);
  assert.notEqual(before, moved);
  assert.equal(before, edited);
});

test("a thread's readers are the thread's; every other view reads the live room", () => {
  assert.deepEqual(readersFocus({ t: 'thread', rootId: '$root' }), {
    t: 'thread',
    rootId: '$root',
  });
  assert.deepEqual(readersFocus({ t: 'event', eventId: '$old' }), { t: 'live' });
  assert.deepEqual(readersFocus({ t: 'pinned' }), { t: 'live' });
});
