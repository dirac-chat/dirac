import assert from 'node:assert/strict';
import test from 'node:test';
import { rowsMoved } from './steadyRows';

const ROW = 40;
const standing = (...keys: string[]) => keys.map((key, index) => ({ key, start: index * ROW }));
/** Where each row stands in a list of these. */
const nowIn =
  (...keys: string[]) =>
  (key: string) => {
    const index = keys.indexOf(key);
    return index < 0 ? undefined : index * ROW;
  };
const SHOWN = standing('a', 'b', 'c', 'd', 'e', 'f', 'g');

test('the rows moved as far as those above them grew or shrank', () => {
  assert.equal(rowsMoved(SHOWN, 3, nowIn('a', 'b', 'c', 'd', 'e', 'f', 'g')), 0);
  assert.equal(rowsMoved(SHOWN, 3, nowIn('new', 'a', 'b', 'c', 'd', 'e', 'f', 'g')), ROW);
  assert.equal(rowsMoved(SHOWN, 3, nowIn('a', 'b', 'c', 'new', 'd', 'e', 'f', 'g')), ROW);
  assert.equal(rowsMoved(SHOWN, 3, nowIn('b', 'c', 'd', 'e', 'f', 'g')), -ROW);
  assert.equal(rowsMoved(SHOWN, 3, nowIn('a', 'b', 'c', 'd', 'new', 'e', 'f', 'g')), 0);
});

test('one that went elsewhere by itself takes no other along', () => {
  // As many rows stand below as above: the list stays as it is scrolled.
  assert.equal(rowsMoved(SHOWN, 3, nowIn('a', 'b', 'c', 'e', 'f', 'g', 'd')), 0);
  assert.equal(rowsMoved(SHOWN, 3, nowIn('a', 'b', 'c', 'e', 'f', 'g')), 0);
});

test('nothing moved where nobody of those near is left', () => {
  assert.equal(rowsMoved(SHOWN, 3, nowIn('x', 'y')), 0);
  assert.equal(rowsMoved([], 0, nowIn('x')), 0);
});
