import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ASSETS, assemble } from './release-assets.mjs';
import { extract, parse, release } from './changelog.mjs';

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

test('puts the upgrade warning first in the release description and the desktop prompt', (t) => {
  const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const { releases } = parse(changelog);
  const tag = 'v2.0.0';
  const fullNotes = extract(
    releases.some((entry) => entry.tag === tag) ? changelog : release(changelog, tag),
    tag
  );
  const [heading, warning, android] = fullNotes.split('\n\n');
  assert.equal(heading, '### Before you update');
  assert.match(warning, /^Updating the desktop or Android app signs you out/);
  assert.match(warning, /Unsent messages and attachments/);
  assert.match(warning, /key backup.*another verified session.*Export Messages Data/);
  assert.match(android, /^On Android.*phone backup/);

  const { notes } = run(workspace(t), { tag, fullNotes });
  assert.equal(notes, `${warning}\n\nRelease notes: https://github.com/dirac-chat/dirac/releases/tag/${tag}`);
  assert.ok(notes.length <= 440);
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
