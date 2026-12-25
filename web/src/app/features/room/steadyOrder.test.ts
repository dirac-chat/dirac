import assert from 'node:assert/strict';
import test from 'node:test';
import { placesOf, readersInPlace } from './steadyOrder';

test('a reaction keeps the place it first had', () => {
  const first = placesOf([], ['a', 'b']);
  assert.deepEqual(first, ['a', 'b']);
  assert.equal(placesOf(first, ['b']), first);
  assert.deepEqual(placesOf(first, ['c', 'b', 'a']), ['a', 'b', 'c']);
});

test('the last to have read stands first', () => {
  assert.deepEqual(readersInPlace({ userIds: [] }, '$1', ['ada', 'bram']).userIds, ['bram', 'ada']);
});

test('while the entry is the same, nobody changes place', () => {
  const first = readersInPlace({ userIds: [] }, '$1', ['ada', 'bram']);
  assert.equal(readersInPlace(first, '$1', ['bram', 'ada']), first);
  const more = readersInPlace(first, '$1', ['bram', 'cleo', 'ada', 'dov']);
  assert.deepEqual(more.userIds, ['dov', 'cleo', 'bram', 'ada']);
  assert.deepEqual(readersInPlace(more, '$1', ['ada', 'dov']).userIds, ['dov', 'ada']);
});

test('another entry has the order of its own', () => {
  const first = readersInPlace({ userIds: [] }, '$1', ['ada', 'bram']);
  assert.deepEqual(readersInPlace(first, '$2', ['bram', 'ada']).userIds, ['ada', 'bram']);
});
