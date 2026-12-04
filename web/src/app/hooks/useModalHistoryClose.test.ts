import test from 'node:test';
import assert from 'node:assert/strict';
import { hasEarlierRoute } from './useModalHistoryClose';

test('Back goes to an earlier route the router made', () => {
  assert.equal(hasEarlierRoute({ usr: null, key: 'a', idx: 1 }), true);
  assert.equal(hasEarlierRoute({ usr: null, key: 'a', idx: 0 }), false);
});

test('Back does not go to an entry the router did not make', () => {
  assert.equal(hasEarlierRoute(null), false);
  assert.equal(hasEarlierRoute(undefined), false);
  assert.equal(hasEarlierRoute('state'), false);
  assert.equal(hasEarlierRoute({}), false);
});
