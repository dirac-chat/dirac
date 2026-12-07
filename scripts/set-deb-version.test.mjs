import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./set-deb-version.sh', import.meta.url));
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
const hasDpkg = process.platform === 'linux' && spawnSync('dpkg-deb', ['--version']).status === 0;

test('Debian orders packaged alpha versions below stable and retains the package data', { skip: !hasDpkg }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dirac-deb-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  const control = join(root, 'DEBIAN');
  mkdirSync(control, { recursive: true });
  writeFileSync(join(control, 'postinst'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  mkdirSync(join(root, 'usr/bin'), { recursive: true });
  writeFileSync(join(root, 'usr/bin/dirac'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  for (const [original, expected] of [
    ['2.0.0', '2.0.0'],
    ['2.0.0-alpha.1', '2.0.0~alpha.1'],
    ['2.0.0-alpha.1.test.c0ffee1', '2.0.0~alpha.1.test.c0ffee1'],
  ]) {
    const deb = join(dir, `dirac ${original}.deb`);
    writeFileSync(join(control, 'control'),
      `Package: dirac\nVersion: ${original}\nArchitecture: amd64\nMaintainer: Test <test@example.com>\nDescription: Test package\n`);
    run('dpkg-deb', '--build', '--root-owner-group', '-Zgzip', root, deb);
    const before = readFileSync(deb);
    const data = run('ar', 'p', deb, 'data.tar.gz');
    const postinst = run('dpkg-deb', '-I', deb, 'postinst');
    run('bash', script, deb, original);
    assert.equal(run('dpkg-deb', '-f', deb, 'Version').toString().trim(), expected);
    assert.deepEqual(run('ar', 'p', deb, 'data.tar.gz'), data);
    assert.deepEqual(run('dpkg-deb', '-I', deb, 'postinst'), postinst);
    if (original.includes('-')) run('dpkg', '--compare-versions', expected, 'lt', '2.0.0');
    else assert.deepEqual(readFileSync(deb), before);
    const repaired = readFileSync(deb);
    run('bash', script, deb, original);
    assert.deepEqual(readFileSync(deb), repaired);
    assert.equal(spawnSync('bash', [script, deb, '3.0.0']).status, 1);
    assert.deepEqual(readFileSync(deb), repaired);
  }
});
