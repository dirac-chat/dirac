import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceOnlyAdvice, isLive, otherDeviceLabel } from './verification';

test('a verification is live until it is done or cancelled', () => {
  assert.equal(isLive({ phase: 'requested' }), true);
  assert.equal(isLive({ phase: 'ready' }), true);
  assert.equal(isLive({ phase: 'compare' }), true);
  assert.equal(isLive({ phase: 'confirmed' }), true);
  assert.equal(isLive({ phase: 'done' }), false);
  assert.equal(isLive({ phase: 'deviceOnly' }), false);
  assert.equal(isLive({ phase: 'cancelled' }), false);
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
