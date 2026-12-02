import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceOnlyAdvice, isLive, notVouchedSummary, otherDeviceLabel } from './verification';

test('a verification is live until it is done or cancelled', () => {
  assert.equal(isLive({ phase: 'requested' }), true);
  assert.equal(isLive({ phase: 'ready' }), true);
  assert.equal(isLive({ phase: 'compare' }), true);
  assert.equal(isLive({ phase: 'confirmed' }), true);
  assert.equal(isLive({ phase: 'done' }), false);
  assert.equal(isLive({ phase: 'deviceOnly' }), false);
  assert.equal(isLive({ phase: 'cancelled' }), false);
});

test('a verification the account does not vouch for says only what was verified', () => {
  assert.equal(
    notVouchedSummary('Bob', true),
    'The device of Bob is verified, but your account does not vouch for Bob.'
  );
  // A QR code verifies the identity alone: no device was.
  assert.equal(
    notVouchedSummary('Bob', false),
    'Bob is not verified: your account does not vouch for Bob.'
  );
});

test('a verification of the device only says why, and what to do', () => {
  assert.match(deviceOnlyAdvice('noUserSigningKey'), /This device has to be verified first/);
  assert.match(deviceOnlyAdvice('notSigned'), /verify them again/);
  assert.match(deviceOnlyAdvice(undefined), /verify them again/);
});

test('the other device is called by its name and ID, as far as they are known', () => {
  assert.equal(
    otherDeviceLabel({ otherDeviceName: 'Harbor laptop', otherDeviceId: 'QWERTYUIOP' }),
    'Harbor laptop (QWERTYUIOP)'
  );
  assert.equal(otherDeviceLabel({ otherDeviceId: 'QWERTYUIOP' }), 'QWERTYUIOP');
  assert.equal(otherDeviceLabel({ otherDeviceName: 'Harbor laptop' }), 'Harbor laptop');
  assert.equal(otherDeviceLabel({}), 'Your other device');
});
