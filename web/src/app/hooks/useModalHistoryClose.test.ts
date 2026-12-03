import test from 'node:test';
import assert from 'node:assert/strict';
import { canGoBackInApp } from './useModalHistoryClose';

test('Back goes to an earlier route the router made', () => {
  assert.equal(canGoBackInApp({ usr: null, key: 'a', idx: 1 }), true);
  assert.equal(canGoBackInApp({ usr: null, key: 'a', idx: 0 }), false);
});

test('Back closes an open modal, even on the first route', () => {
  assert.equal(canGoBackInApp({ idx: 0, __diracModalHistoryToken: 'settings:1:x' }), true);
});

test('Back does not go to an entry the router did not make', () => {
  assert.equal(canGoBackInApp(null), false);
  assert.equal(canGoBackInApp(undefined), false);
  assert.equal(canGoBackInApp('state'), false);
  assert.equal(canGoBackInApp({}), false);
});
