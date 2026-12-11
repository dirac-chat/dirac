import test from 'node:test';
import assert from 'node:assert/strict';
import { dropKindAt } from './touchDropKind';

const tile = { top: 100, height: 40 };

test('a space takes a drop above, into it, or below, by where the finger is', () => {
  const all = ['reorder-above', 'reorder-below', 'make-child'] as const;
  assert.equal(dropKindAt([...all], tile, 102), 'reorder-above');
  assert.equal(dropKindAt([...all], tile, 120), 'make-child');
  assert.equal(dropKindAt([...all], tile, 138), 'reorder-below');
});

test('a space in a folder or a gap takes only what it allows', () => {
  const sides = ['reorder-above', 'reorder-below'] as const;
  assert.equal(dropKindAt([...sides], tile, 119), 'reorder-above');
  assert.equal(dropKindAt([...sides], tile, 121), 'reorder-below');
  assert.equal(dropKindAt(['reorder-above'], tile, 139), 'reorder-above');
  assert.equal(dropKindAt([], tile, 120), undefined);
});
