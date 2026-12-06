import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestRowInView, newestRowInView } from './timelineRead';

const rows = [
  { id: 'a', top: 0, bottom: 100 },
  { id: 'b', top: 100, bottom: 200 },
  { id: 'c', top: 200, bottom: 300 },
];

test('the newest row reaching into the view is the one seen last', () => {
  assert.equal(latestRowInView(rows, 50, 250), 'c');
  assert.equal(latestRowInView(rows, 0, 150), 'b');
  // A row ending where the view starts, or starting where it ends, is not seen.
  assert.equal(latestRowInView(rows, 0, 200), 'b');
  assert.equal(latestRowInView(rows, 300, 400), undefined);
});

test('the room is read only once its newest row is on screen', () => {
  assert.equal(newestRowInView(rows, 150, 350, true), true);
  // Within a few pixels of the bottom, with the newest row still below.
  assert.equal(newestRowInView(rows, 52, 200, true), false);
  // Newer rows are loaded but not mounted: the newest mounted is not the room's.
  assert.equal(newestRowInView(rows, 150, 350, false), false);
  assert.equal(newestRowInView([], 0, 100, true), false);
});
