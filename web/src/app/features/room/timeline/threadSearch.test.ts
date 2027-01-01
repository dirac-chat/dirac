import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimelineItem } from '../../../../backend/protocol.gen';
import { eventIn } from './eventIn';
import { LAST_REPLIES_MS, nextInSearch } from './threadSearch';

const event = (id: string, eventId?: string) => ({ kind: 'event', id, eventId } as TimelineItem);
const day = { kind: 'virtual', id: 'day' } as TimelineItem;
const replies = [day, event('1', '$one'), event('2', '$two')];
const search = (over: Partial<Parameters<typeof nextInSearch>[0]> = {}) =>
  nextInSearch({
    items: replies,
    targetId: '$old',
    rootId: '$root',
    atStart: false,
    isLoading: false,
    ...over,
  });

test('the newest of two messages with one event ID is the one', () => {
  assert.equal(eventIn([event('1', '$a'), day, event('2', '$a')], '$a')?.id, '2');
  assert.equal(eventIn([event('1')], undefined), undefined, 'one that is still sent has no ID');
  assert.equal(eventIn(replies, '$none'), undefined);
});

test('a message that is here ends the search, whatever else is known', () => {
  assert.equal(search({ targetId: '$one', atStart: true, isLoading: true }), 'found');
});

test('page after page is asked for, one at a time', () => {
  assert.equal(search(), 'loadOlder');
  assert.equal(search({ isLoading: true }), 'wait');
});

test('a thread that is here as a whole is left at once', () => {
  const items = [event('0', '$root'), ...replies];
  assert.deepEqual(search({ items, atStart: true }), { leaveIn: 0 });
});

test('without its first message the last ones are waited for', () => {
  assert.deepEqual(search({ atStart: true }), { leaveIn: LAST_REPLIES_MS });
});
