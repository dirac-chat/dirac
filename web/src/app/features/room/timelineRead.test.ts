import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverProbes, rowEndInView } from './timelineRead';

test('a row is seen once its end is in the view', () => {
  const row = { left: 0, right: 400, top: 200, bottom: 300 };
  assert.equal(rowEndInView(row, 0, 300), true);
  assert.equal(rowEndInView(row, 250, 600), true);
  // Its top shows at the bottom of the view, the rest is below.
  assert.equal(rowEndInView(row, 0, 210), false);
  assert.equal(rowEndInView(row, 0, 290), false);
  // Within two pixels, for fractional layouts.
  assert.equal(rowEndInView(row, 0, 298.5), true);
  // Scrolled past.
  assert.equal(rowEndInView(row, 300, 600), false);
  assert.equal(rowEndInView({ left: 0, right: 0, top: 10, bottom: 10 }, 0, 100), false);
});

test('a row is probed across its visible part', () => {
  const view = { left: 100, right: 500, top: 0, bottom: 400 };
  assert.deepEqual(coverProbes({ left: 100, right: 500, top: 300, bottom: 500 }, view), [
    { x: 160, y: 350 },
    { x: 300, y: 350 },
    { x: 440, y: 350 },
  ]);
  assert.deepEqual(coverProbes({ left: 100, right: 500, top: 400, bottom: 500 }, view), []);
});
