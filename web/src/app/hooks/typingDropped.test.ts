import test from 'node:test';
import assert from 'node:assert/strict';
import { dropAll, followDropped, typingLine } from './typingDropped';

const ANA = '@ana:example.org';
const BO = '@bo:example.org';
const shown = (typing: string[], stopped: string[] = []) => ({ typing, stopped });

test('the line shows the typing, then those who just stopped', () => {
  assert.deepEqual(typingLine(shown([BO], [ANA]), new Map()), [BO, ANA]);
});

test('someone dropped stays away while the homeserver goes on naming them', () => {
  let dropped = dropAll(shown([ANA]));
  assert.deepEqual(typingLine(shown([ANA]), dropped), []);
  // The same notice again, however often, is not a new one.
  const again = followDropped(dropped, shown([ANA]));
  assert.equal(again, dropped);
  dropped = followDropped(dropped, shown([BO, ANA]));
  assert.deepEqual(typingLine(shown([BO, ANA]), dropped), [BO]);
});

test('someone dropped stays away through the moment after they stopped', () => {
  let dropped = dropAll(shown([ANA]));
  dropped = followDropped(dropped, shown([], [ANA]));
  assert.deepEqual(typingLine(shown([], [ANA]), dropped), []);
});

test('named anew after they stopped, they show again', () => {
  let dropped = dropAll(shown([ANA]));
  dropped = followDropped(dropped, shown([], [ANA]));
  dropped = followDropped(dropped, shown([ANA]));
  assert.deepEqual(typingLine(shown([ANA]), dropped), [ANA]);
});

test('named anew after they were gone, they show again', () => {
  let dropped = dropAll(shown([ANA]));
  dropped = followDropped(dropped, shown([]));
  assert.equal(dropped.size, 0);
  assert.deepEqual(typingLine(shown([ANA]), dropped), [ANA]);
});

test('someone dropped in the moment after they stopped shows when named again', () => {
  let dropped = dropAll(shown([], [ANA]));
  assert.deepEqual(typingLine(shown([], [ANA]), dropped), []);
  dropped = followDropped(dropped, shown([ANA]));
  assert.deepEqual(typingLine(shown([ANA]), dropped), [ANA]);
});
