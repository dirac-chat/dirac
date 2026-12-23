import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namesIn, readPart, secondsOf, shareOut } from './suiteParts.mjs';

const LENGTHS = { long: 100, half: 50, other: 45, short: 10, brief: 5 };
const seconds = (suite) => LENGTHS[suite];
const total = (runs) => runs.reduce((sum, suite) => sum + seconds(suite), 0);

test('every suite is in exactly one part, and the parts are about as long', () => {
  const parts = shareOut(Object.keys(LENGTHS), 2, { seconds });
  assert.deepEqual(parts.flat().sort(), Object.keys(LENGTHS).sort());
  assert.deepEqual(parts, [
    ['long', 'brief'],
    ['half', 'other', 'short'],
  ]);
  assert.deepEqual(parts.map(total), [105, 105]);
});

test('the runs of a repeated suite are spread over the parts', () => {
  const parts = shareOut(['half'], 4, { repeat: 10, seconds });
  assert.deepEqual(
    parts.map((runs) => runs.length),
    [3, 3, 2, 2]
  );
});

test('one part alone keeps the order given, round after round', () => {
  assert.deepEqual(shareOut(['short', 'long'], 1, { repeat: 2, seconds }), [
    ['short', 'long', 'short', 'long'],
  ]);
});

test('one of several parts runs its longest suite first in every round', () => {
  assert.deepEqual(shareOut(['short', 'long'], 2, { repeat: 4, seconds })[0], [
    'long',
    'short',
    'long',
    'short',
  ]);
});

test('with more parts than runs some have none', () => {
  assert.deepEqual(shareOut(['long'], 3, { seconds }), [['long'], [], []]);
});

test('a suite counts by its time in the browser, else in Chromium, else as an ordinary one', () => {
  const times = { chromium: { hooks: 11, editor: 20 }, webkit: { hooks: 40 } };
  assert.equal(secondsOf('hooks', 'webkit', times), 40);
  assert.equal(secondsOf('editor', 'webkit', times), 20);
  assert.equal(secondsOf('hooks', 'chrome', times), 11);
  assert.equal(secondsOf('brand-new', 'webkit', times), 30);
  assert.ok(secondsOf('message-markdown', 'chromium') > 60);
});

test('a part is written as its number and how many there are', () => {
  assert.deepEqual(readPart('3/12'), { part: 3, parts: 12 });
  ['0/12', '13/12', '3', '', '3/12/2', '-1/2', undefined].forEach((text) =>
    assert.throws(() => readPart(text), /Not a part/)
  );
});

test('names are separated by spaces, commas or both', () => {
  assert.deepEqual(namesIn(['hooks, editor', 'uia-fallback', '']), [
    'hooks',
    'editor',
    'uia-fallback',
  ]);
});
