import assert from 'node:assert/strict';
import test from 'node:test';
import { byOrderKey } from './sort';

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
