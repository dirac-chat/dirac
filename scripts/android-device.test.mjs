import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdb, discoverDevice, parseDevices, tauriDeviceName } from './android-device.mjs';

const healthy = 'RF8N30ABCDE device product:pa3q model:SM_S938U transport_id:3\n';
function fixture(listings, { failProbe = false, ...options } = {}) {
  let time = 0, index = 0;
  const calls = [], notices = [], env = {};
  const run = args => {
    calls.push(args);
    if (args[0] === 'devices') return listings[Math.min(index++, listings.length - 1)];
    if (args.includes('getprop')) {
      if (failProbe && !calls.some(args => args[0] === 'kill-server')) throw new Error('timed out after 5 seconds');
      return 'arm64-v8a\r\n';
    }
    return '';
  };
  return { calls, notices, env, result: () => discoverDevice({ run, env, now: () => time,
    sleep: async ms => { time += ms; }, waitSeconds: 3, notice: message => notices.push(message), windows: true, ...options }) };
}

test('parses full serials, long listings, unauthorized and offline states', () => {
  assert.deepEqual(parseDevices(`List of devices attached\r\n(no serial number) device model:SM_S938U transport_id:2\r\nabc unauthorized\noff offline\n${healthy}`), [
    { serial: '(no serial number)', state: 'device', transport: '2' },
    { serial: 'abc', state: 'unauthorized', transport: undefined },
    { serial: 'off', state: 'offline', transport: undefined },
    { serial: 'RF8N30ABCDE', state: 'device', transport: '3' },
  ]);
});
test('healthy phone is probed and never restarts ADB', async () => {
  const f = fixture([healthy]);
  assert.equal((await f.result()).abi, 'arm64-v8a');
  assert.deepEqual(f.calls.map(args => args[0]), ['devices', '-s']);
});
test('recovers malformed serial instead of declaring the phone absent', async () => {
  const f = fixture(['(no serial number) device transport_id:2', healthy]);
  assert.equal((await f.result()).serial, 'RF8N30ABCDE');
  assert.equal(f.calls.filter(args => args[0] === 'kill-server').length, 1);
  assert.ok(!f.calls.some(args => args.includes('(no serial number)')));
});
test('a nominally online but hung transport is recovered', async () => {
  const f = fixture([healthy], { failProbe: true });
  assert.equal((await f.result()).serial, 'RF8N30ABCDE');
  assert.ok(f.calls.some(args => args[0] === 'kill-server'));
});
test('empty discovery waits and retries with supported USB backend', async () => {
  const f = fixture(['', '', healthy]);
  assert.equal((await f.result()).legacy, true);
  assert.equal(f.env.ADB_USB_LEGACY, '1');
  assert.equal(f.calls.filter(args => args[0] === 'kill-server').length, 2);
});
test('authorization can complete while waiting without resetting the server', async () => {
  const f = fixture(['RF8N30ABCDE unauthorized', healthy]);
  await f.result();
  assert.ok(!f.calls.some(args => args[0] === 'kill-server'));
});
test('multiple devices require selection, preserving shared server', async () => {
  const listing = healthy + 'emulator-5554 device transport_id:4';
  await assert.rejects(fixture([listing]).result, /-Device SERIAL/);
  const f = fixture([listing], { serial: 'emulator-5554' });
  assert.equal((await f.result()).serial, 'emulator-5554');
  const missing = fixture([healthy], { serial: 'other' });
  await assert.rejects(missing.result, /did not become ready/);
  assert.ok(!missing.calls.some(args => args[0] === 'kill-server'));
});
test('persistent absence/offline/unauthorized have bounded retries and useful errors', async () => {
  for (const [listing, error] of [['', /no devices listed/], ['abc offline', /abc: offline/],
    ['abc unauthorized', /Always allow from this computer/]]) {
    const f = fixture([listing]);
    await assert.rejects(f.result, error);
    assert.ok(f.calls.filter(args => args[0] === 'devices').length <= 4);
    assert.ok(f.calls.filter(args => args[0] === 'kill-server').length <= 2);
  }
});
test('native ADB errors are exposed, device name probe can fall back to model', () => {
  assert.throws(() => createAdb('nonexistent-dirac-adb.exe', {})(['devices']), /adb devices:/);
  assert.equal(tauriDeviceName(args => {
    if (args.includes('dumpsys')) throw new Error('timeout');
    return 'SM_S938U\r\n';
  }, 'abc'), 'SM_S938U');
});
