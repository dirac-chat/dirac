import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { scanFailureText, scannerUnverified } from './verification';

test('a scan refused because this device is unverified says so in the words of the backend', () => {
  const error = new BackendError({ code: 'conflict', message: 'This device is not verified yet.' });
  assert.equal(scannerUnverified(error), true);
  assert.equal(scanFailureText(error), 'This device is not verified yet.');
});

test('any other failed scan can be tried again', () => {
  const other = new BackendError({ code: 'bad_request', message: 'keys' });
  assert.equal(scannerUnverified(other), false);
  assert.equal(scanFailureText(other), 'That is not the code of this verification.');
  [new BackendError({ code: 'internal', message: 'store' }), new Error('x')].forEach((error) => {
    assert.equal(scannerUnverified(error), false);
    assert.match(scanFailureText(error), /Try again/);
  });
});
