import assert from 'node:assert/strict';
import { test } from 'node:test';
import { START, moved, outputSize, rectOf, settled } from './cut';

const photo = { width: 1600, height: 1200 };
const panorama = { width: 3000, height: 500 };

test('at first the frame holds as much of the picture as fits, from its middle', () => {
  const tall = rectOf(photo, START);
  assert.deepEqual([tall.left, tall.width], [0, 1600]);
  assert.ok(Math.abs(tall.top - (1200 - 1600 / 3) / 2) < 1e-9);
  assert.deepEqual(rectOf(panorama, START), { left: 750, top: 0, width: 1500, height: 500 });
});

test('a cut never leaves the picture', () => {
  const far = rectOf(photo, { x: 5, y: -5, zoom: 2 });
  assert.deepEqual([far.left, far.top], [800, 0]);
  assert.equal(settled(photo, { ...START, zoom: 9 }).zoom, 4);
  assert.equal(settled(photo, { ...START, zoom: 0.2 }).zoom, 1);
});

test('the picture follows the finger', () => {
  const near = { x: 0.5, y: 0.5, zoom: 2 };
  const before = rectOf(photo, near);
  const after = rectOf(photo, moved(photo, near, 0.1, -0.1));
  // A tenth of the frame to the right shows what lies a tenth further left.
  assert.ok(Math.abs(before.left - after.left - before.width / 10) < 1e-9);
  assert.ok(Math.abs(after.top - before.top - before.width / 10) < 1e-9);
});

test('a banner is not made larger than its cut', () => {
  assert.deepEqual(outputSize({ width: 900, height: 300 }), { width: 900, height: 300 });
  assert.deepEqual(outputSize({ width: 4000, height: 1333 }), { width: 1500, height: 500 });
});
