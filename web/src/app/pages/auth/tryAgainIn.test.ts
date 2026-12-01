import assert from 'node:assert/strict';
import test from 'node:test';
import { tryAgainIn } from './tryAgainIn';

test('a limit without a time to wait asks for later', () => {
  assert.equal(tryAgainIn(undefined), 'Try again later.');
});

test('a short wait is said in seconds, rounded up', () => {
  assert.equal(tryAgainIn(0), 'Try again in a moment.');
  assert.equal(tryAgainIn(1000), 'Try again in a moment.');
  assert.equal(tryAgainIn(1001), 'Try again in 2 seconds.');
  assert.equal(tryAgainIn(59_000), 'Try again in 59 seconds.');
});

test('a long wait is said in minutes, rounded up', () => {
  assert.equal(tryAgainIn(60_000), 'Try again in a minute.');
  assert.equal(tryAgainIn(61_000), 'Try again in 2 minutes.');
  // Synapse's and Tuwunel's default for password logins.
  assert.equal(tryAgainIn(330_000), 'Try again in 6 minutes.');
});
