#!/usr/bin/env node
// What Tauri runs before every app build (`beforeBuildCommand`): for Android,
// the preparation of the generated project first, so no way of building it
// skips that (an app without it has no certificate verifier and fails every
// https request); then the web client.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroid } from './prepare-android.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Runs the steps for `platform` (Tauri's `TAURI_ENV_PLATFORM`). `prepare` and
 * `buildWeb` are the steps themselves, given for tests.
 */
export function beforeBuild({
  platform = process.env.TAURI_ENV_PLATFORM,
  genDir = join(repoRoot, 'src-tauri/gen/android'),
  prepare = prepareAndroid,
  buildWeb = () => {
    const built = spawnSync('npm', ['run', 'build'], {
      cwd: join(repoRoot, 'web'),
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (built.status !== 0) throw new Error('the web client did not build');
  },
} = {}) {
  if (platform === 'android') {
    if (!existsSync(join(genDir, 'app/build.gradle.kts'))) {
      throw new Error(`no generated Android project in ${genDir}: run tauri android init first`);
    }
    prepare(genDir);
  }
  buildWeb();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    beforeBuild();
  } catch (error) {
    console.error(`before-build: ${error.message}`);
    process.exitCode = 1;
  }
}
