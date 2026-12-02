import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { keyChangeReplaced } from './keyChange';

test('a change of key that another one replaced is told apart', () => {
  const replaced = new BackendError({ code: 'not_found', message: 'replaced elsewhere' });
  assert.equal(keyChangeReplaced(replaced), true);
});

test('any other failure leaves the change to try again', () => {
  (['network', 'matrix', 'bad_request', 'internal'] as const).forEach((code) => {
    assert.equal(keyChangeReplaced(new BackendError({ code, message: code })), false);
  });
  assert.equal(keyChangeReplaced(new Error('not_found')), false);
});
