import assert from 'node:assert/strict';
import { test } from 'node:test';
import { within } from './bounded.mjs';

test('a step that never settles gives way to the fallback', async () => {
  assert.equal(await within(() => new Promise(() => {}), 5, 'gave up'), 'gave up');
});

test('a step that settles in time gives its value, and one that fails the fallback', async () => {
  assert.equal(await within(async () => 'shown', 1000), 'shown');
  assert.equal(
    await within(
      async () => {
        throw new Error('gone');
      },
      1000,
      ''
    ),
    ''
  );
});
