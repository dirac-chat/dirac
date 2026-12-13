import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDigits, qrFailureMessage, qrModes, scansOn, shownQrLogin } from './qrSignIn';

test('a phone scans first and a computer shows first, where both can', () => {
  assert.deepEqual(qrModes(true, true, true), { first: 'scan', other: 'show' });
  assert.deepEqual(qrModes(true, true, false), { first: 'show', other: 'scan' });
});

test('only what the device and the homeserver can do is offered', () => {
  assert.deepEqual(qrModes(true, false, true), { first: 'show' });
  assert.deepEqual(qrModes(false, true, false), { first: 'scan' });
  assert.deepEqual(qrModes(false, false, false), {});
});

test('the scanner stays open only for a code that was the wrong one', () => {
  assert.equal(scansOn('notACode'), true);
  assert.equal(scansOn('sameSide'), true);
  assert.equal(scansOn('wrongCheckCode'), false);
  assert.equal(scansOn(undefined), false);
});

test('a canceled sign-in says nothing, and each side is told its own', () => {
  assert.equal(qrFailureMessage('new', 'cancelled', 'x'), undefined);
  assert.notEqual(
    qrFailureMessage('new', 'sameSide', undefined),
    qrFailureMessage('signedIn', 'sameSide', undefined)
  );
  assert.equal(qrFailureMessage('new', 'other', 'why'), 'The sign-in did not work: why');
  assert.equal(qrFailureMessage('new', undefined, undefined), 'The sign-in did not work.');
});

test('only the attempt this view started is shown', () => {
  const before = { attempt: 'before', phase: 'failed' as const };
  assert.equal(shownQrLogin(before, 'now'), undefined);
  assert.equal(shownQrLogin(before, undefined), undefined);
  assert.equal(shownQrLogin({ attempt: 'now', phase: 'starting' }, 'now')?.phase, 'starting');
  assert.equal(shownQrLogin(null, 'now'), undefined);
});

test('the number is two digits, however it was typed', () => {
  assert.equal(checkDigits(' 0 7'), '07');
  assert.equal(checkDigits('1234'), '12');
  assert.equal(checkDigits('ab'), '');
});
