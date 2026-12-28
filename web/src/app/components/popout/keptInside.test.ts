import test from 'node:test';
import assert from 'node:assert/strict';
import { inside } from './keptInside';

test('a menu stays where it is wanted while it fits', () => {
  assert.equal(inside(100, 200, 800), 100);
});

test('one that would stick out ends at the edge', () => {
  assert.equal(inside(700, 200, 800), 592);
  assert.equal(inside(-50, 200, 800), 8);
});

test('one without enough room shows its beginning', () => {
  assert.equal(inside(100, 900, 800), 8);
});
