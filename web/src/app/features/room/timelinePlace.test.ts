import assert from 'node:assert/strict';
import test from 'node:test';
import { spaceAtRest } from './timelinePlace';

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
