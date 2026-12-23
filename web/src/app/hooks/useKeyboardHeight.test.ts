import assert from 'node:assert/strict';
import test from 'node:test';
import { closedHeight } from './useKeyboardHeight';

const at = (width: number, height: number, typing = false) => ({ width, height, typing });

test('a keyboard that opens leaves the height it takes away', () => {
  assert.equal(closedHeight(1032, at(1376, 1032, true), at(1376, 620, true), 0), 1032);
  // It closes: the field may have lost the focus before.
  assert.equal(closedHeight(1032, at(1376, 620), at(1376, 800), 412), 1032);
  assert.equal(closedHeight(1032, at(1376, 800), at(1376, 1032), 232), 1032);
});

test('a device that is turned is not a keyboard', () => {
  assert.equal(closedHeight(1376, at(1032, 1376), at(1376, 1032), 0), 1032);
});

test('a keyboard stays up while the device is turned', () => {
  assert.equal(closedHeight(1376, at(1032, 1000, true), at(1376, 620, true), 376), 996);
});

test('a window made lower is not a keyboard', () => {
  assert.equal(closedHeight(1032, at(900, 1032), at(900, 640), 0), 640);
});
