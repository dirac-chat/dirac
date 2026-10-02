import assert from 'node:assert/strict';
import test from 'node:test';
import { isLive, otherDeviceLabel } from './verification';

test('a verification is live until it is done or cancelled', () => {
  assert.equal(isLive({ phase: 'requested' }), true);
  assert.equal(isLive({ phase: 'ready' }), true);
  assert.equal(isLive({ phase: 'compare' }), true);
  assert.equal(isLive({ phase: 'confirmed' }), true);
  assert.equal(isLive({ phase: 'done' }), false);
  assert.equal(isLive({ phase: 'cancelled' }), false);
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
