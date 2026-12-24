import assert from 'node:assert/strict';
import test from 'node:test';
import { sliderValue } from './sliderValue';

test('a place in a sound is a whole second', () => {
  assert.equal(sliderValue(2.4, 9, 1), 2);
  assert.equal(sliderValue(2.5, 9, 1), 3);
});

test('a volume is a tenth, without the dust of sums', () => {
  assert.equal(sliderValue(0.1 + 0.2, 1, 0.1), 0.3);
  assert.equal(sliderValue(0.7 - 0.1, 1, 0.1), 0.6);
  assert.equal(sliderValue(0.04, 1, 0.1), 0);
});

test('a slider ends where it ends, whatever the length', () => {
  assert.equal(sliderValue(-3, 9, 1), 0);
  assert.equal(sliderValue(-Infinity, 9, 1), 0);
  assert.equal(sliderValue(Infinity, 4.3, 1), 4.3);
  assert.equal(sliderValue(4.6, 4.8, 1), 4.8, 'not past the end');
});
