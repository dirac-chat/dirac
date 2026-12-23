import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggested } from './people';

const PEOPLE = [
  { userId: '@tomas:sky.example', displayName: 'Tomas Rey' },
  { userId: '@ada:harbor.example', displayName: 'Ada Brook' },
  { userId: '@quiet:harbor.example' },
];
const ids = (typed: string, chosen: string[] = []) =>
  suggested(PEOPLE, typed, chosen).map(({ userId }) => userId);

test('people are found by the beginning of a name, of a later word, or of the address', () => {
  assert.deepEqual(ids('ad'), ['@ada:harbor.example']);
  assert.deepEqual(ids('REY'), ['@tomas:sky.example']);
  assert.deepEqual(ids('@qui'), ['@quiet:harbor.example']);
  assert.deepEqual(ids('qui'), ['@quiet:harbor.example']);
  assert.deepEqual(ids('sky'), []);
});

test('a name that begins so comes before one that has it anywhere', () => {
  // Quiet has none; Ada Brook and Tomas Rey both have an "r".
  assert.deepEqual(ids('r'), ['@tomas:sky.example', '@ada:harbor.example']);
  assert.deepEqual(ids('oma'), ['@tomas:sky.example']);
});

test('nothing typed suggests nobody, and nobody chosen is suggested again', () => {
  assert.deepEqual(ids('  '), []);
  assert.deepEqual(ids('ada', ['@ada:harbor.example']), []);
  assert.deepEqual(ids('@ada:harbor.example', ['@ada:harbor.example']), []);
});

test('an address written out in full can be chosen also when nobody knows it', () => {
  assert.deepEqual(ids('@new:lumen.example'), ['@new:lumen.example']);
  assert.deepEqual(ids('@new'), []);
  assert.deepEqual(ids('@ada:harbor.example'), ['@ada:harbor.example']);
});

test('only so many are shown, by name', () => {
  const many = Array.from({ length: 9 }, (_, index) => ({
    userId: `@a${index}:harbor.example`,
    displayName: `A ${9 - index}`,
  }));
  assert.deepEqual(
    suggested(many, 'a', []).map(({ displayName }) => displayName),
    ['A 1', 'A 2', 'A 3', 'A 4']
  );
});
