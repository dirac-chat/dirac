import test from 'node:test';
import assert from 'node:assert/strict';
import type { Device, DeviceList, Session } from './protocol.gen';
import { keepDeviceTrust, keepSessionTrust } from './keptTrust';

const session = (fields: Partial<Session>) =>
  ({ verificationError: false, verificationChecking: false, ...fields } as Session);
const device = (deviceId: string, fields: Partial<Device> = {}): Device => ({
  deviceId,
  current: false,
  verificationError: false,
  ...fields,
});
const list = (status: DeviceList['status'], devices: Device[]): DeviceList => ({
  status,
  devices,
});

test('a session read again keeps the last verification, marked as checking', () => {
  const kept = keepSessionTrust(
    session({ verified: true }),
    session({ verificationChecking: true })
  );
  assert.equal(kept.verified, true);
  assert.equal(kept.verificationChecking, true);
});

test('an answer, or a failed read, replaces the kept verification at once', () => {
  const held = session({ verified: true });
  assert.equal(keepSessionTrust(held, session({ verified: false })).verified, false);
  assert.equal(
    keepSessionTrust(held, session({ verified: false, verificationChecking: true })).verified,
    false
  );
  const failed = keepSessionTrust(
    held,
    session({ verificationError: true, verificationChecking: true })
  );
  assert.equal(failed.verified, undefined);
  assert.equal(failed.verificationError, true);
});

test('rows read again keep their trust, and keep a row the new read has not listed', () => {
  const held = list('ready', [
    device('HERE', { current: true, verified: true }),
    device('PHONE', { hasKeys: true, verified: true, ed25519Key: 'a' }),
    device('TABLET', { hasKeys: true, verified: false, ed25519Key: 'b' }),
  ]);
  const kept = keepDeviceTrust(held, list('checking', [device('HERE', { current: true })]));
  assert.deepEqual(
    kept.devices.map((row) => [row.deviceId, row.verified]),
    [
      ['HERE', true],
      ['PHONE', true],
      ['TABLET', false],
    ]
  );
  assert.equal(kept.status, 'checking');
});

test('a row with a new key, or an answer, is not given the old trust', () => {
  const held = list('ready', [device('PHONE', { hasKeys: true, verified: true, ed25519Key: 'a' })]);
  const newKey = keepDeviceTrust(held, list('checking', [device('PHONE', { ed25519Key: 'z' })]));
  assert.equal(newKey.devices[0].verified, undefined);
  const failed = keepDeviceTrust(
    held,
    list('checking', [device('PHONE', { verificationError: true })])
  );
  assert.equal(failed.devices[0].verified, undefined);
  assert.equal(failed.devices[0].verificationError, true);
});

test('a list read or failed replaces the rows, a removed device with them', () => {
  const held = list('ready', [device('PHONE', { verified: true })]);
  assert.deepEqual(keepDeviceTrust(held, list('ready', [])).devices, []);
  assert.deepEqual(keepDeviceTrust(held, list('error', [])).devices, []);
});
