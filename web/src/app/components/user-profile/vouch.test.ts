import assert from 'node:assert/strict';
import test from 'node:test';
import { vouchShown } from './vouch';

test('a user is shown as verified only while the stream is live', () => {
  const verified = { hasIdentity: true, verified: true };
  assert.equal(vouchShown(verified, 'ready'), 'verified');
  assert.equal(vouchShown(verified, 'ended'), 'unverified');
  assert.equal(vouchShown({ hasIdentity: true, verified: false }, 'ready'), 'unverified');
  assert.equal(vouchShown({ hasIdentity: false, verified: false }, 'ready'), undefined);
  assert.equal(vouchShown(undefined, 'loading'), undefined);
});
