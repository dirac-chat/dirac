import assert from 'node:assert/strict';
import test from 'node:test';
import { quotedBy, resultTarget, threadOf } from './resultTarget';

const event = (relation?: object, unsigned?: Record<string, unknown>) => ({
  event_id: '$found',
  content: { body: 'pier', ...(relation ? { 'm.relates_to': relation } : {}) },
  unsigned,
});

test('a result leads to its message, in the thread it is in or starts', () => {
  assert.deepEqual(resultTarget(event()), {
    eventId: '$found',
    threadRootId: undefined,
    ofEdit: false,
  });
  assert.equal(
    resultTarget(event({ rel_type: 'm.thread', event_id: '$root' })).threadRootId,
    '$root'
  );
  const starts = { 'm.relations': { 'm.thread': { count: 1 } } };
  assert.equal(resultTarget(event(undefined, starts)).threadRootId, '$found');
});

test('an edit leads to the message edited, whose thread it does not know', () => {
  assert.deepEqual(resultTarget(event({ rel_type: 'm.replace', event_id: '$first' })), {
    eventId: '$first',
    ofEdit: true,
  });
});

test('what cannot be read has no thread', () => {
  assert.equal(threadOf({ event_id: '$found' }), undefined);
  assert.equal(threadOf(event({ rel_type: 'm.thread' })), undefined);
});

test('a result quotes what it answers, but not what stands in for a thread', () => {
  const answer = { 'm.in_reply_to': { event_id: '$asked' } };
  const thread = { rel_type: 'm.thread', event_id: '$root', ...answer };
  assert.equal(quotedBy(event()), undefined);
  assert.deepEqual(quotedBy(event(answer)), { eventId: '$asked' });
  assert.deepEqual(quotedBy(event(thread)), { eventId: '$asked', threadRootId: '$root' });
  assert.equal(quotedBy(event({ ...thread, is_falling_back: true })), undefined);
});
