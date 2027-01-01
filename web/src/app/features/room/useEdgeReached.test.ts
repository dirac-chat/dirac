import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimelineItem } from '../../../backend/protocol.gen';
import { lastOnSide, outermostEvent, reachesStill } from './useEdgeReached';

const event = (id: string, eventId?: string) => ({ kind: 'event', id, eventId } as TimelineItem);
const day = { kind: 'virtual', id: 'day', v: { t: 'dateDivider', ts: 1 } } as TimelineItem;

test('the last message on a side is told by its own ID, past lines and unsent ones', () => {
  const items = [day, event('0:1', '$a'), event('0:2', '$b'), event('0:3')];
  assert.equal(outermostEvent(items, 1), '0:1');
  assert.equal(outermostEvent(items, -1), '0:3');
  assert.equal(lastOnSide(items, 1), '$a');
  assert.equal(lastOnSide(items, -1), '$b');
  assert.equal(lastOnSide([day], 1), undefined);
  assert.equal(lastOnSide([], -1), undefined);
});

test('a list that starts anew reaches as far only once the same message is there', () => {
  const before = [event('0:1', '$a'), event('0:2', '$b'), event('0:3', '$c')];
  const last = lastOnSide(before, 1);
  assert.ok(reachesStill(before, 1, last));
  // A new backend counts from the start again: the name in the list says nothing.
  const after = [event('0:1', '$c')];
  assert.ok(!reachesStill(after, 1, last));
  assert.ok(reachesStill([event('0:5', '$a'), event('0:4', '$b'), ...after], 1, last));
  assert.ok(reachesStill(after, 1, undefined), 'nothing was known');
});
