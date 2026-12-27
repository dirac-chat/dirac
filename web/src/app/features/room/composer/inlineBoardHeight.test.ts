import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inlineBoardHeight } from './inlineBoardHeight';

test('the board takes the place of the keyboard, and never stands beside it', () => {
  const down = { keyboardHeight: 0, lastKeyboardHeight: 310, viewportHeight: 800 };
  assert.equal(inlineBoardHeight(down, false, 60), 310);
  // The keyboard is about to go: nothing jumps.
  const up = { keyboardHeight: 310, lastKeyboardHeight: 310, viewportHeight: 490 };
  assert.equal(inlineBoardHeight(up, false, 60), 0);
  // While one looks for an emoji it is over the keyboard, below the box.
  assert.equal(inlineBoardHeight(up, true, 60), 350);
  assert.equal(inlineBoardHeight(up, true, 200), 210);
  assert.equal(inlineBoardHeight(up, true, 400), 160);
});
