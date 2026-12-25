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
  'desktop-linux/deb/Dirac_1.10.0_amd64.deb.sig': signature,
  'desktop-linux/rpm/Dirac-1.10.0-1.x86_64.rpm': 'rpm',
  'desktop-linux/rpm/Dirac-1.10.0-1.x86_64.rpm.sig': signature,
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
  assemble({ ...dirs, tag: 'v1.10.0', repository: 'dirac-chat/dirac', now: new Date('2026-10-02T00:00:00Z'), ...extra });

test('renames every installer to its stable name and writes the updater manifest', (t) => {
  const dirs = workspace(t);
  const manifest = run(dirs);
  assert.deepEqual(readdirSync(dirs.output).sort(), [...ASSETS.map((asset) => asset.name), 'latest.json'].sort());
  assert.equal(readFileSync(join(dirs.output, 'Dirac.apk'), 'utf8'), 'apk');
  assert.deepEqual(manifest, JSON.parse(readFileSync(join(dirs.output, 'latest.json'), 'utf8')));
  assert.equal(manifest.version, '1.10.0');
  assert.equal(manifest.notes, 'Release notes: https://github.com/dirac-chat/dirac/releases/tag/v1.10.0');
  assert.equal(manifest.pub_date, '2026-10-02T00:00:00.000Z');
  assert.deepEqual(Object.keys(manifest.platforms).sort(), [
    'darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'linux-x86_64-deb',
    'linux-x86_64-rpm', 'windows-x86_64',
  ]);
  assert.equal(manifest.platforms['linux-x86_64-deb'].url, 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_amd64.deb');
  assert.equal(manifest.platforms['linux-x86_64-rpm'].url, 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_x86_64.rpm');
  assert.deepEqual(manifest.platforms['windows-x86_64'], {
    signature,
    url: 'https://github.com/dirac-chat/dirac/releases/download/v1.10.0/Dirac_x64-setup.exe',
  });
  assert.equal(manifest.platforms['linux-x86_64'].signature, signature);
  assert.equal(manifest.platforms['darwin-aarch64'].url, manifest.platforms['darwin-x86_64'].url);
});

test('puts a release warning first in the desktop prompt when the release has one', (t) => {
  const tag = 'v1.10.0';
  const warning = 'This release needs a new sign-in on this device.';
  const fullNotes = `### Before you update\n\n${warning}\n\n### Fixed\n\n- A fix.\n`;

  const { notes, changes } = run(workspace(t), { tag, fullNotes });
  assert.equal(notes, `${warning}\n\nRelease notes: https://github.com/dirac-chat/dirac/releases/tag/${tag}`);
  assert.ok(notes.length <= 440);
  // The app's own dialog, which scrolls, shows the whole section.
  assert.equal(changes, `${fullNotes.trim()}\n\n[View all release notes on GitHub](https://github.com/dirac-chat/dirac/releases)`);
});

test("the app's own update dialog gets the changelog section, up to a limit and in whole lines", (t) => {
  const tag = 'v1.10.0';
  const last = '[View all release notes on GitHub](https://github.com/dirac-chat/dirac/releases)';
  const line = '- Something **new** in `the app`.\n';
  const { notes, changes } = run(workspace(t), { tag, fullNotes: `### New\n\n${line.repeat(3_000)}` });
  assert.ok(changes.length < 41_000);
  assert.ok(changes.endsWith(`\n${line}\n${last}`));
  // Older apps show `notes` in a native box: a link and nothing of the section.
  assert.equal(notes, `Release notes: https://github.com/dirac-chat/dirac/releases/tag/${tag}`);
  assert.equal('changes' in run(workspace(t)), false);
});

test('refuses to put a long warning in the updater dialog', (t) => {
  const fullNotes = `### Before you update\n\n${'a'.repeat(361)}\n\n### Fixed\n\n- A fix.\n`;
  const dirs = workspace(t);
  assert.throws(() => run(dirs, { fullNotes }), /up to 360 characters/);
  assert.equal(existsSync(dirs.output), false);
});

test('refuses to publish when a platform is missing, duplicated or unsigned', (t) => {
  const { 'android/Dirac.apk': apk, ...withoutApk } = built;
  assert.throws(() => run(workspace(t, withoutApk)), /expected exactly one Dirac\.apk, found 0/);

  const twice = { ...built, 'desktop-linux/deb/other_amd64.deb': 'deb' };
  assert.throws(() => run(workspace(t, twice)), /expected exactly one Dirac_amd64\.deb, found 2/);

  const { 'desktop-macos/macos/Dirac.app.tar.gz.sig': sig, ...unsigned } = built;
  assert.throws(() => run(workspace(t, unsigned)), /signature for Dirac_universal\.app\.tar\.gz, found 0/);

  const { 'desktop-linux/deb/Dirac_1.10.0_amd64.deb.sig': debSig, ...withoutDebSig } = built;
  assert.throws(() => run(workspace(t, withoutDebSig)), /signature for Dirac_amd64\.deb, found 0/);
  const { 'desktop-linux/rpm/Dirac-1.10.0-1.x86_64.rpm.sig': rpmSig, ...withoutRpmSig } = built;
  assert.throws(() => run(workspace(t, withoutRpmSig)), /signature for Dirac_x86_64\.rpm, found 0/);

  const empty = { ...built, 'desktop-windows/nsis/Dirac_1.10.0_x64-setup.exe.sig': '' };
  assert.throws(() => run(workspace(t, empty)), /looks empty/);
});

test('refuses anything that is not a plain release tag and writes nothing', (t) => {
  const dirs = workspace(t);
  assert.throws(() => run(dirs, { tag: 'main' }), /not a release tag/);
  assert.equal(existsSync(dirs.output), false);
});

test('a pre-release keeps the stable asset names and gives the updater its version', (t) => {
  // The names Tauri gives the bundles of 2.0.0-alpha.1.
  const prerelease = Object.fromEntries(Object.entries(built).map(([file, content]) => [file.replace('1.10.0', '2.0.0-alpha.1'), content]));
  assert.ok(Object.keys(prerelease).includes('desktop-linux/rpm/Dirac-2.0.0-alpha.1-1.x86_64.rpm'));
  const dirs = workspace(t, prerelease);
  const manifest = run(dirs, { tag: 'v2.0.0-alpha.1' });
  assert.deepEqual(readdirSync(dirs.output).sort(), [...ASSETS.map((asset) => asset.name), 'latest.json'].sort());
  assert.equal(manifest.version, '2.0.0-alpha.1');
  assert.equal(manifest.notes, 'Release notes: https://github.com/dirac-chat/dirac/releases/tag/v2.0.0-alpha.1');
  assert.equal(manifest.platforms['windows-x86_64'].url,
    'https://github.com/dirac-chat/dirac/releases/download/v2.0.0-alpha.1/Dirac_x64-setup.exe');
  for (const tag of ['v2.0.0-preview.1', 'v2.0.0-alpha.01', '2.0.0-alpha.1', 'v2.0.0+1']) {
    assert.throws(() => run(workspace(t, prerelease), { tag }), /not a release tag/, tag);
  }
});
