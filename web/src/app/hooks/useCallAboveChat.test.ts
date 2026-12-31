import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsCallAboveChat, wholeHeight } from './useCallAboveChat';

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

/** What fits at the end of these sizes of a window, all of them with a field in focus. */
const afterTyping = (screen: [number, number], sizes: [number, number][]) => {
  const at = ([width, height]: [number, number]) => ({ width, height, typing: true });
  let last = at(sizes[0]);
  let whole = last.height;
  sizes.slice(1).forEach((size) => {
    const now = at(size);
    whole = wholeHeight(whole, last, now, { width: screen[0], height: screen[1] });
    last = now;
  });
  return fitsCallAboveChat(last.width, whole);
};

test('a phone turned with its keyboard open is still a phone', () => {
  const upright: [number, number] = [412, 915];
  // Once with a moment without the keyboard, and closed afterwards.
  assert.equal(afterTyping(upright, [upright, [412, 579], [915, 388]]), false);
  assert.equal(afterTyping(upright, [upright, [412, 579], [915, 388], [915, 200]]), false);
  assert.equal(afterTyping(upright, [upright, [412, 579], [915, 200], [915, 388]]), false);
  assert.equal(
    afterTyping(
      [440, 956],
      [
        [440, 956],
        [440, 576],
        [956, 230],
      ]
    ),
    false
  );
});

test('a small foldable held upright keeps the call above over its keyboard', () => {
  assert.equal(
    afterTyping(
      [561, 744],
      [
        [561, 744],
        [561, 444],
      ]
    ),
    true
  );
});

test('a window is as high as it is, though the screen is told of later', () => {
  const at = (width: number, height: number) => ({ width, height, typing: true });
  // A foldable that is opened, and a window that was low.
  assert.equal(wholeHeight(840, at(360, 840), at(674, 841), { width: 360, height: 840 }), 841);
  assert.equal(wholeHeight(480, at(820, 480), at(820, 1180), { width: 820, height: 480 }), 1180);
});

test('a tablet keeps the call above over its keyboard, also when it is turned', () => {
  assert.equal(
    afterTyping(
      [960, 600],
      [
        [960, 600],
        [960, 320],
      ]
    ),
    true
  );
  assert.equal(
    afterTyping(
      [800, 1280],
      [
        [800, 1280],
        [800, 860],
        [1280, 430],
      ]
    ),
    true
  );
  assert.equal(
    afterTyping(
      [674, 841],
      [
        [674, 841],
        [674, 541],
      ]
    ),
    true
  );
});
