import test from 'node:test';
import assert from 'node:assert/strict';
import type { Verification } from '../../backend/protocol.gen';
import { signInNotice, signInRequest } from './verificationRequest';

const ANA = '@ana:example.org';
const request = (over: Partial<Verification> = {}): Verification =>
  ({
    flowId: 'flow',
    incoming: true,
    otherUserId: ANA,
    otherDeviceId: 'LAPTOP',
    phase: 'requested',
    expired: false,
    ...over,
  } as Verification);

test('only an unanswered request of another device of the account waits', () => {
  assert.equal(signInRequest(request(), ANA), 'waiting');
  assert.equal(signInRequest(request({ phase: 'cancelled', expired: true }), ANA), 'expired');
  assert.equal(signInRequest(request({ phase: 'cancelled' }), ANA), undefined);
  assert.equal(signInRequest(request({ phase: 'compare' }), ANA), undefined);
  assert.equal(signInRequest(request({ incoming: false }), ANA), undefined);
  assert.equal(signInRequest(request({ otherUserId: '@bo:example.org' }), ANA), undefined);
  assert.equal(signInRequest(null, ANA), undefined);
});

test('a notification names the device that asks and what it asks for', () => {
  assert.match(signInNotice(request({ otherDeviceName: 'Dirac Web' }), true).body, /^Dirac Web /);
  assert.equal(signInNotice(request(), true).title, 'New sign-in to verify');
  assert.equal(signInNotice(request(), false).body, 'LAPTOP asks to verify this device.');
});
