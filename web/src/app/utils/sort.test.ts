import assert from 'node:assert/strict';
import test from 'node:test';
import { byOrderKey, byTsOldToNew } from './sort';

test('equal order keys compare equal, so the next rule decides between them', () => {
  assert.equal(byOrderKey('a', 'a'), 0);
  assert.equal(byOrderKey(undefined, undefined), 0);
});

test('order keys compare the same both ways round', () => {
  const keys = [undefined, 'a', 'b', 'a~', '~'];
  keys.forEach((a) =>
    keys.forEach((b) => assert.equal(Math.sign(byOrderKey(a, b)) + Math.sign(byOrderKey(b, a)), 0))
  );
  assert.equal(byOrderKey('a', 'b'), -1);
  assert.equal(byOrderKey('a', undefined), -1);
});

test('the lowest key comes first, and items without one come last', () => {
  assert.deepEqual(['b', undefined, 'a~', ' ', 'B', undefined, 'a'].sort(byOrderKey), [
    ' ',
    'B',
    'a',
    'a~',
    'b',
    undefined,
    undefined,
  ]);
  // Array.sort leaves undefined out, so ask for it directly, and for an empty key.
  assert.equal(byOrderKey(undefined, 'a'), 1);
  assert.equal(byOrderKey('', 'a'), 1);
  assert.equal(byOrderKey('', undefined), 0);
});

test('the oldest comes first by time', () => {
  assert.deepEqual([30, 10, 20, 10].sort(byTsOldToNew), [10, 10, 20, 30]);
  assert.equal(byTsOldToNew(5, 5), 0);
});
