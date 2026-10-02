import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ASSETS, assemble } from './release-assets.mjs';

const signature = 'c2lnbmF0dXJlIHBsYWNlaG9sZGVyIGZvciB0ZXN0cyBvbmx5IDEyMzQ1Njc4OTA=';
const built = {
  'desktop-windows/nsis/Dirac_1.10.0_x64-setup.exe': 'exe',
  'desktop-windows/nsis/Dirac_1.10.0_x64-setup.exe.sig': signature,
  'desktop-linux/appimage/Dirac_1.10.0_amd64.AppImage': 'appimage',
  'desktop-linux/appimage/Dirac_1.10.0_amd64.AppImage.sig': `${signature}\n`,
  'desktop-linux/deb/Dirac_1.10.0_amd64.deb': 'deb',
  'desktop-linux/rpm/Dirac-1.10.0-1.x86_64.rpm': 'rpm',
  'desktop-macos/dmg/Dirac_1.10.0_universal.dmg': 'dmg',
  'desktop-macos/macos/Dirac.app.tar.gz': 'app',
  'desktop-macos/macos/Dirac.app.tar.gz.sig': signature,
  'android/Dirac.apk': 'apk',
};

function workspace(t, files = built) {
  const base = mkdtempSync(join(tmpdir(), 'dirac-assets-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(base, 'in', file)), { recursive: true });
    writeFileSync(join(base, 'in', file), content);
  }
  return { input: join(base, 'in'), output: join(base, 'out') };
}

const run = (dirs, extra = {}) =>
  assemble({ ...dirs, tag: 'v1.10.0', repository: 'dirac-chat/dirac', notes: '### Fixed\n\n- A thing.\n', now: new Date('2026-10-02T00:00:00Z'), ...extra });

test('renames every installer to its stable name and writes the updater manifest', (t) => {
  const dirs = workspace(t);
  const manifest = run(dirs);
  assert.deepEqual(readdirSync(dirs.output).sort(), [...ASSETS.map((asset) => asset.name), 'latest.json'].sort());
  assert.equal(readFileSync(join(dirs.output, 'Dirac.apk'), 'utf8'), 'apk');
  assert.deepEqual(manifest, JSON.parse(readFileSync(join(dirs.output, 'latest.json'), 'utf8')));
  assert.equal(manifest.version, '1.10.0');
  assert.equal(manifest.notes, '### Fixed\n\n- A thing.');
  assert.equal(manifest.pub_date, '2026-10-02T00:00:00.000Z');
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64']);

  // When the build also signs the .deb and .rpm, they get their own updater entries.
  const signedPackages = workspace(t, {
    ...built,
    'desktop-linux/deb/Dirac_1.10.0_amd64.deb.sig': signature,
    'desktop-linux/rpm/Dirac-1.10.0-1.x86_64.rpm.sig': signature,
  });
  const withPackages = run(signedPackages);
  assert.equal(withPackages.platforms['linux-x86_64-deb'].url, 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_amd64.deb');
  assert.equal(withPackages.platforms['linux-x86_64-rpm'].url, 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_x86_64.rpm');
  assert.equal(withPackages.platforms['linux-x86_64'].url, manifest.platforms['linux-x86_64'].url);
  assert.deepEqual(manifest.platforms['windows-x86_64'], {
    signature,
    url: 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_x64-setup.exe',
  });
  assert.equal(manifest.platforms['linux-x86_64'].signature, signature);
  assert.equal(manifest.platforms['darwin-aarch64'].url, manifest.platforms['darwin-x86_64'].url);
});

test('refuses to publish when a platform is missing, duplicated or unsigned', (t) => {
  const { 'android/Dirac.apk': apk, ...withoutApk } = built;
  assert.throws(() => run(workspace(t, withoutApk)), /expected exactly one Dirac\.apk, found 0/);

  const twice = { ...built, 'desktop-linux/deb/other_amd64.deb': 'deb' };
  assert.throws(() => run(workspace(t, twice)), /expected exactly one Dirac_amd64\.deb, found 2/);

  const { 'desktop-macos/macos/Dirac.app.tar.gz.sig': sig, ...unsigned } = built;
  assert.throws(() => run(workspace(t, unsigned)), /signature for Dirac_universal\.app\.tar\.gz, found 0/);

  const empty = { ...built, 'desktop-windows/nsis/Dirac_1.10.0_x64-setup.exe.sig': '' };
  assert.throws(() => run(workspace(t, empty)), /looks empty/);
});

test('refuses anything that is not a plain release tag and writes nothing', (t) => {
  const dirs = workspace(t);
  assert.throws(() => run(dirs, { tag: 'main' }), /not a release tag/);
  assert.equal(existsSync(dirs.output), false);
});
