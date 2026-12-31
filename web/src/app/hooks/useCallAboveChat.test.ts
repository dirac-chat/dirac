import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsCallAboveChat } from './useCallAboveChat';

test('a window as large as half an iPad has a call above its chat', () => {
  // An iPad mini, an iPad Pro 13, an open foldable.
  assert.equal(fitsCallAboveChat(561, 744), true);
  assert.equal(fitsCallAboveChat(683, 1032), true);
  assert.equal(fitsCallAboveChat(674, 841), true);
});

test('a phone has not, upright or on its side', () => {
  assert.equal(fitsCallAboveChat(480, 1040), false);
  assert.equal(fitsCallAboveChat(1040, 480), false);
});
