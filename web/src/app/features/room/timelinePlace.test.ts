import assert from 'node:assert/strict';
import test from 'node:test';
import { isTooLate, spaceAtRest } from './timelinePlace';

test('no space is left below the newest row', () => {
  assert.equal(spaceAtRest(4200, 0, 60), 0);
  assert.equal(spaceAtRest(-300, 0, 60), 0);
});

test('the rows that left keep their height below, others get an estimate', () => {
  assert.equal(spaceAtRest(4200, 80, 60), 4200);
  assert.equal(spaceAtRest(-300, 80, 60), 4800);
  assert.equal(spaceAtRest(0, 10, 60), 600);
  // Not the room of a whole history.
  assert.equal(spaceAtRest(0, 5000, 60), 9600);
});

test('a position from before the view was moved is told from one after it', () => {
  // Older messages joined above, on the way up.
  const up = { from: 220, to: 5820, turned: 0, way: -1 };
  assert.ok(isTooLate(180, up, 9000));
  assert.ok(!isTooLate(5780, up, 9000));
  // Messages left above, on the way down.
  const down = { from: 5000, to: 1100, turned: 0, way: 1 };
  assert.ok(isTooLate(5040, down, 9000));
  assert.ok(!isTooLate(1140, down, 9000));
});

test('a quick scroll back to near where the view was before is no late position', () => {
  const down = { from: 5000, to: 1100, turned: 3000, way: 1 };
  assert.ok(!isTooLate(4100, down, 9000));
  assert.ok(isTooLate(8000, down, 9000));
  // Still gliding after a turn from before the move.
  assert.ok(!isTooLate(4100, { ...down, turned: 0 }, 9000));
  // At the end of the rows both come to the same.
  assert.ok(!isTooLate(6000, { ...down, turned: 6000 }, 6000));
});
