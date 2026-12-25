import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendError } from '../../../backend/client';
import { scanFailureText, scannerUnverified, stillDue } from './verification';

test('a scan refused because this device is unverified says so in the words of the backend', () => {
  const error = new BackendError({ code: 'conflict', message: 'This device is not verified yet.' });
  assert.equal(scannerUnverified(error), true);
  assert.equal(scanFailureText(error), 'This device is not verified yet.');
});

test('any other failed scan can be tried again', () => {
  const other = new BackendError({ code: 'bad_request', message: 'keys' });
  assert.equal(scannerUnverified(other), false);
  assert.equal(scanFailureText(other), 'That code belongs to a different verification request.');
  [new BackendError({ code: 'internal', message: 'store' }), new Error('x')].forEach((error) => {
    assert.equal(scannerUnverified(error), false);
    assert.match(scanFailureText(error), /Try again/);
  });
});

test('a failure is told only while the verification has not gone on without the action', () => {
  assert.equal(stillDue('accept', 'ready'), true);
  assert.equal(stillDue('accept', 'compare'), false);
  assert.equal(stillDue('emoji', 'compare'), false);
  assert.equal(stillDue('confirm', 'confirmed'), true);
  assert.equal(stillDue('confirm', 'done'), false);
  assert.equal(stillDue('confirm', 'cancelled'), false);
  assert.equal(stillDue('cancel', 'cancelled'), true);
});
