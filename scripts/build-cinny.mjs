#!/usr/bin/env node
// beforeBuildCommand wrapper: build the bundled cinny web client for a
// desktop/Android release, injecting the discrete release version (from
// src-tauri/tauri.conf.json) as DIRAC_APP_VERSION. cinny's vite.config.js reads
// that env var for __APP_VERSION__, so the in-app About screen and auth footer
// match the release without anyone editing web/package.json.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));

const result = spawnSync('npm', ['run', 'build'], {
  cwd: join(root, 'cinny'),
  stdio: 'inherit',
  shell: process.platform === 'win32', // npm is npm.cmd on Windows
  env: { ...process.env, DIRAC_APP_VERSION: version },
});

if (result.error) {
  console.error(result.error);
}
process.exit(result.status ?? 1);
