import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  androidDevices,
  authorityOutcome,
  authorityScript,
  leftByRun,
  removeByHand,
} from './androidDevice.mjs';

const own = '-----BEGIN CERTIFICATE-----\nthe suite authority\n-----END CERTIFICATE-----\n';
const other = '-----BEGIN CERTIFICATE-----\nsomeone else\n-----END CERTIFICATE-----\n';

/**
 * Runs the install script in a folder standing in for the device's.
 *
 * @param {string} [found]
 * @param {{ pushed?: string, seal?: (file: string) => string }} [options]
 */
const install = (found, { pushed = own, seal } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-authority-'));
  const target = join(dir, 'cd2c0415.0');
  const copy = join(dir, 'pushed.pem');
  writeFileSync(copy, pushed);
  if (found !== undefined) writeFileSync(target, found);
  const output = execFileSync('sh', ['-c', authorityScript({ pushed: copy, target, seal })])
    .toString()
    .trim();
  return {
    output,
    target,
    left: existsSync(target) ? readFileSync(target, 'utf8') : undefined,
    files: readdirSync(dir).sort(),
  };
};

test("the suite's own authority found on the device is reused, not refused", () => {
  const found = install(own);
  assert.equal(found.output, 'reused');
  assert.equal(found.left, own);
  // Reused, it is not this run's to take away.
  assert.deepEqual(authorityOutcome(found.output, { target: found.target }), {
    installed: false,
  });
  // Nothing else stays: not the pushed copy, not a partial one.
  assert.deepEqual(found.files, ['cd2c0415.0']);
});

test('an authority that is not the suite own is refused, saying how to remove it', () => {
  const found = install(other);
  assert.equal(found.output, 'occupied');
  assert.equal(found.left, other);
  assert.throws(
    () => authorityOutcome(found.output, { target: found.target, serial: 'emulator-5586' }),
    (error) =>
      error instanceof Error &&
      error.message.includes(found.target) &&
      error.message.includes(removeByHand(found.target, 'emulator-5586'))
  );
});

test('an authority is installed where there is none, or only an empty leftover', () => {
  [undefined, ''].forEach((found) => {
    const placed = install(found);
    assert.equal(placed.output, 'placed', JSON.stringify(found));
    assert.equal(placed.left, own);
    assert.deepEqual(authorityOutcome(placed.output, { target: placed.target }), {
      installed: true,
    });
    assert.deepEqual(placed.files, ['cd2c0415.0']);
  });
});

test('a copy that fails leaves nothing under the authority name', () => {
  const failed = install(undefined, { seal: () => 'false' });
  assert.equal(failed.output, 'failed');
  assert.deepEqual(failed.files, []);
  assert.throws(() => authorityOutcome(failed.output, { target: failed.target }), /not installed/);
});

test('only what the run saved is taken away', () => {
  const before = [
    '/sdcard/Download/phone-notes-old1.txt',
    '/sdcard/Download/holiday.jpg',
    '/sdcard/Pictures/dirac-share-1.png',
  ];
  const after = [
    ...before,
    '/sdcard/Download/phone-notes-9kp5.txt',
    '/sdcard/Download/sunset-5xo3.png',
    '/sdcard/Download/large-copy-k4u6.webm (1)',
    '/sdcard/Download/sealed-large-r7fu.webm',
    '/sdcard/Movies/dirac-video-17.mp4',
    '/sdcard/Download/someone-elses.pdf',
  ];
  assert.deepEqual(leftByRun(before, after), [
    '/sdcard/Download/phone-notes-9kp5.txt',
    '/sdcard/Download/sunset-5xo3.png',
    '/sdcard/Download/large-copy-k4u6.webm (1)',
    '/sdcard/Download/sealed-large-r7fu.webm',
    '/sdcard/Movies/dirac-video-17.mp4',
  ]);
});

test('the list of devices is asked for again while another device starts or stops', async () => {
  const failing = (times) => {
    let asked = 0;
    return {
      devices: async () => {
        asked += 1;
        if (asked <= times) throw new Error('android.devices: FAIL');
        return ['phone'];
      },
    };
  };
  assert.deepEqual(await androidDevices(failing(2), { tries: 3, pause: 0 }), ['phone']);
  await assert.rejects(
    androidDevices(failing(3), { tries: 3, pause: 0 }),
    /android\.devices: FAIL/
  );
});
