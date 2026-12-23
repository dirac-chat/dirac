#!/usr/bin/env node
// What Tauri runs before every app build (`beforeBuildCommand`) and every dev
// run (`beforeDevCommand`, with the argument `dev`): for Android and iOS, the
// preparation of the generated project first, so no way of building it skips
// that (an Android app without it has no certificate verifier and fails every
// HTTPS request); then the web client, built, or served for the dev run.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAndroid } from './prepare-android.mjs';
import { prepareIos } from './prepare-ios.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Whether `platform` (Tauri's `TAURI_ENV_PLATFORM`, the OS part of the Rust
 * target) is Android: `android`, or `androideabi` for 32-bit ARM.
 */
export const isAndroid = (platform) => platform === 'android' || platform === 'androideabi';

/** Whether `platform` is iOS or iPadOS, on a device or in the simulator. */
export const isIos = (platform) => platform === 'ios';

/**
 * Prepares the generated project of a mobile `platform`: Android's in
 * `genDir`, or the Xcode project, which `prepareApple` finds itself.
 */
function prepareFor(platform, genDir, prepare, prepareApple) {
  if (isIos(platform)) prepareApple();
  if (!isAndroid(platform)) return;
  if (!existsSync(join(genDir, 'app/build.gradle.kts'))) {
    throw new Error(`no generated Android project in ${genDir}: run tauri android init first`);
  }
  prepare(genDir);
}

const webDir = join(repoRoot, 'web');
const npmOptions = {
  cwd: webDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
};

/**
 * Runs the build steps for `platform` (Tauri's `TAURI_ENV_PLATFORM`).
 * `prepare`, `prepareApple` and `buildWeb` are the steps themselves, given for
 * tests.
 */
export function beforeBuild({
  platform = process.env.TAURI_ENV_PLATFORM,
  genDir = join(repoRoot, 'src-tauri/gen/android'),
  prepare = prepareAndroid,
  prepareApple = prepareIos,
  buildWeb = () => {
    const built = spawnSync('npm', ['run', 'build'], npmOptions);
    if (built.status !== 0) throw new Error('the web client did not build');
  },
} = {}) {
  prepareFor(platform, genDir, prepare, prepareApple);
  buildWeb();
}

/**
 * The npm arguments that start the web client's dev server for the hook's
 * command line `argv` (`node before-build.mjs dev [vite arguments]`).
 */
export const devServerArgs = (argv) => {
  const serverArgs = argv.slice(3);
  return serverArgs.length > 0 ? ['start', '--', ...serverArgs] : ['start'];
};

/**
 * Runs the dev steps for `platform`: the same preparation, then the web
 * client's dev server, which Tauri leaves running, with `serverArgs` (such as
 * `--port`). `prepare`, `prepareApple` and `startWeb` are the steps
 * themselves, given for tests.
 */
export function beforeDev({
  platform = process.env.TAURI_ENV_PLATFORM,
  genDir = join(repoRoot, 'src-tauri/gen/android'),
  prepare = prepareAndroid,
  prepareApple = prepareIos,
  serverArgs = [],
  startWeb = () => {
    const server = spawn(
      'npm',
      devServerArgs(['node', 'before-build.mjs', 'dev', ...serverArgs]),
      npmOptions
    );
    server.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
    });
    ['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => server.kill(signal)));
  },
} = {}) {
  prepareFor(platform, genDir, prepare, prepareApple);
  startWeb();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'dev') beforeDev({ serverArgs: process.argv.slice(3) });
    else beforeBuild();
  } catch (error) {
    console.error(`before-build: ${error.message}`);
    process.exitCode = 1;
  }
}
