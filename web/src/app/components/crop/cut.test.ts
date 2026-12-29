import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANNER, PICTURE, START, isAll, moved, outputSize, rectOf, settled } from './cut';

const photo = { width: 1600, height: 1200 };
const panorama = { width: 3000, height: 500 };

test('at first the frame holds as much of the picture as fits, from its middle', () => {
  const tall = rectOf(BANNER, photo, START);
  assert.deepEqual([tall.left, tall.width], [0, 1600]);
  assert.ok(Math.abs(tall.top - (1200 - 1600 / 3) / 2) < 1e-9);
  assert.deepEqual(rectOf(BANNER, panorama, START), {
    left: 750,
    top: 0,
    width: 1500,
    height: 500,
  });
});

test('a cut never leaves the picture', () => {
  const far = rectOf(BANNER, photo, { x: 5, y: -5, zoom: 2 });
  assert.deepEqual([far.left, far.top], [800, 0]);
  assert.equal(settled(BANNER, photo, { ...START, zoom: 9 }).zoom, 4);
  assert.equal(settled(BANNER, photo, { ...START, zoom: 0.2 }).zoom, 1);
});

test('the picture follows the finger', () => {
  const near = { x: 0.5, y: 0.5, zoom: 2 };
  const before = rectOf(BANNER, photo, near);
  const after = rectOf(BANNER, photo, moved(BANNER, photo, near, 0.1, -0.1));
  // A tenth of the frame to the right shows what lies a tenth further left.
  assert.ok(Math.abs(before.left - after.left - before.width / 10) < 1e-9);
  assert.ok(Math.abs(after.top - before.top - before.width / 10) < 1e-9);
});

test('a banner is not made larger than its cut', () => {
  assert.deepEqual(outputSize(BANNER, { width: 900, height: 300 }), { width: 900, height: 300 });
  assert.deepEqual(outputSize(BANNER, { width: 4000, height: 1333 }), { width: 1500, height: 500 });
});

test('a picture is a square from the middle, never larger than its cut', () => {
  assert.deepEqual(rectOf(PICTURE, photo, START), { left: 200, top: 0, width: 1200, height: 1200 });
  const end = rectOf(PICTURE, photo, moved(PICTURE, photo, START, 1, 1));
  assert.deepEqual([end.left, end.top], [0, 0]);
  assert.deepEqual(outputSize(PICTURE, { width: 90, height: 90 }), { width: 90, height: 90 });
  assert.deepEqual(outputSize(PICTURE, { width: 1200, height: 1200 }), {
    width: 1024,
    height: 1024,
  });
});

test('nothing is left out only of a picture that has the shape, taken whole', () => {
  const square = { width: 333, height: 333 };
  assert.equal(isAll(PICTURE, square, START), true);
  // Nearer and back again by the keys ends a hair off.
  assert.equal(isAll(PICTURE, square, { ...START, zoom: 1.0000001 }), true);
  assert.equal(isAll(PICTURE, square, { ...START, zoom: 1.1 }), false);
  assert.equal(isAll(PICTURE, photo, START), false);
});
