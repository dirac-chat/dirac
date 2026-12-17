import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downscaleRgba, fitWithin } from './downscaleRgba';

test('a preview fits its square and keeps the picture’s shape', () => {
  assert.deepEqual(fitWithin(4032, 3024, 320), { width: 320, height: 240 });
  assert.deepEqual(fitWithin(3024, 4032, 320), { width: 240, height: 320 });
  assert.deepEqual(fitWithin(100, 50, 320), { width: 100, height: 50 });
  assert.deepEqual(fitWithin(5000, 1, 320), { width: 320, height: 1 });
});

test('shrinking averages every pixel a target pixel covers', () => {
  // 4x2: left half red, right half blue; shrunk to 2x1.
  const data = new Uint8ClampedArray(4 * 2 * 4);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const at = (y * 4 + x) * 4;
      data.set(x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], at);
    }
  }
  const small = downscaleRgba({ width: 4, height: 2, data }, 2);
  assert.equal(small.width, 2);
  assert.equal(small.height, 1);
  assert.deepEqual(Array.from(small.data), [255, 0, 0, 255, 0, 0, 255, 255]);

  // A checkerboard averages to grey.
  const board = new Uint8ClampedArray(2 * 2 * 4);
  board.set([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]);
  const grey = downscaleRgba({ width: 2, height: 2, data: board }, 1);
  assert.deepEqual(Array.from(grey.data), [128, 128, 128, 255]);
});

test('a picture already small enough is handed back as it is', () => {
  const data = new Uint8ClampedArray(3 * 2 * 4).fill(7);
  const source = { width: 3, height: 2, data };
  assert.equal(downscaleRgba(source, 320), source);
});
