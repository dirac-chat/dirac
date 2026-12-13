import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SWIPE_SLOP,
  SWIPE_START,
  SWIPE_THRESHOLD,
  SwipeReplyState,
  swipeMoved,
  swipeOffset,
  swipeProgress,
} from './swipeReply';

const drag = (...points: [number, number][]): SwipeReplyState =>
  points.reduce((state, [dx, dy]) => swipeMoved(state, dx, dy), SWIPE_START);

test('nothing moves before the direction is clear', () => {
  assert.deepEqual(drag([-4, 3], [-9, 9]), SWIPE_START);
});

test('a swipe to the left moves the message with the finger', () => {
  assert.deepEqual(drag([-SWIPE_SLOP, 0]), { phase: 'swiping', offset: 0, armed: false });
  assert.deepEqual(drag([-12, 2], [-40, 4]), { phase: 'swiping', offset: 30, armed: false });
});

test('a mostly vertical start is a scroll for good, however far left it drifts', () => {
  assert.equal(drag([-8, 12]).phase, 'released');
  assert.equal(drag([-12, 10]).phase, 'released');
  assert.equal(drag([-5, 14], [-60, 20], [-200, 20]).phase, 'released');
});

test('a swipe to the right is left to the chat list for good', () => {
  assert.equal(drag([12, 0]).phase, 'released');
  assert.equal(drag([12, 0], [-200, 0]).phase, 'released');
});

test('a swipe keeps its direction when the finger wanders up or down', () => {
  const state = drag([-20, 3], [-90, 80]);
  assert.equal(state.phase, 'swiping');
  assert.equal(state.armed, true);
});

test('it answers from the threshold on, and not before', () => {
  assert.equal(drag([-20, 0], [-(SWIPE_SLOP + SWIPE_THRESHOLD - 1), 0]).armed, false);
  assert.equal(drag([-20, 0], [-(SWIPE_SLOP + SWIPE_THRESHOLD), 0]).armed, true);
});

test('coming back disarms it, with slack against a trembling finger', () => {
  const armed: [number, number] = [-(SWIPE_SLOP + SWIPE_THRESHOLD), 0];
  assert.equal(drag([-20, 0], armed, [armed[0] + 5, 0]).armed, true);
  assert.equal(drag([-20, 0], armed, [armed[0] + 12, 0]).armed, false);
  assert.deepEqual(drag([-20, 0], armed, [30, 0]), { phase: 'swiping', offset: 0, armed: false });
});

test('past the threshold the message resists, and never goes far', () => {
  const near = swipeOffset(SWIPE_THRESHOLD + 20) - SWIPE_THRESHOLD;
  const far = swipeOffset(SWIPE_THRESHOLD + 40) - SWIPE_THRESHOLD;
  assert.ok(near > 0 && near < 20 && far > near && far - near < near);
  assert.ok(swipeOffset(1000) <= SWIPE_THRESHOLD + 20);
  assert.equal(swipeOffset(-30), 0);
});

test('the icon has fully come at the threshold', () => {
  assert.equal(swipeProgress(0), 0);
  assert.equal(swipeProgress(SWIPE_THRESHOLD / 2), 0.5);
  assert.equal(swipeProgress(SWIPE_THRESHOLD + 20), 1);
});
