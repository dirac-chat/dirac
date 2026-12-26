import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANNER, PICTURE, START } from './cut';
import { goesAsItIs, triesFor } from './cutMoving';

const MB = 1024 * 1024;
const start = { moves: true, width: 900, height: 300, frames: 30 };

test('only a small file of which nothing is cut off goes up as it is', () => {
  const size = { width: 900, height: 300 };
  assert.equal(goesAsItIs(size, START, 3 * MB, start), true);
  assert.equal(goesAsItIs(size, START, 5 * MB, start), false, 'too many bytes');
  assert.equal(goesAsItIs(size, { ...START, x: 0.4 }, MB, start), false, 'moved');
  assert.equal(goesAsItIs(size, { ...START, zoom: 2 }, MB, start), false, 'nearer');
  assert.equal(goesAsItIs({ width: 900, height: 900 }, START, MB, start), false, 'too high');
  assert.equal(goesAsItIs(size, START, MB, { ...start, frames: 5000 }), false, 'too long');
});

test('a cut is never made larger, always 3 to 1, and smaller the longer it is', () => {
  const [first, ...rest] = triesFor(BANNER, { width: 3000, height: 1000 }, 40);
  assert.deepEqual([first.width, first.height], [900, 300]);
  rest.reduce((before, one) => {
    assert.ok(one.width < before.width || one.quality < before.quality);
    return one;
  }, first);
  triesFor(BANNER, { width: 500, height: 500 / 3 }, 10).forEach(({ width, height }) => {
    assert.equal(width, height * 3);
    assert.ok(width <= 500);
  });
  const [long] = triesFor(BANNER, { width: 3000, height: 1000 }, 1000);
  assert.ok(long.width * long.height * 1000 <= 48_000_000, `${long.width}`);
  assert.ok(long.width > 300, `${long.width}`);
});

test('a moving picture is cut to a square no wider than it is uploaded', () => {
  const [first] = triesFor(PICTURE, { width: 1200, height: 1200 }, 40);
  assert.deepEqual([first.width, first.height], [512, 512]);
  triesFor(PICTURE, { width: 90, height: 90 }, 2).forEach(({ width, height }) => {
    assert.equal(width, height);
    assert.ok(width <= 90);
  });
});
