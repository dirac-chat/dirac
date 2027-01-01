// Runs the web client's unit tests.
//
// Pure unit tests share two Node+tsx processes (`--test-isolation=none`)
// instead of spawning a fresh Node+tsx process for each of 200+ files, which
// cuts CPU time by ~75%. Files that install fake-indexeddb, mutate globals
// without restoring them, or depend on import-time module singletons are
// automatically detected and run in isolated processes.

import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const walk = (dir, match, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, match, out);
    else if (entry.isFile() && match(entry.name)) out.push(full);
  }
  return out;
};

const files = [
  ...walk(path.join(webRoot, 'src'), (name) => name.endsWith('.test.ts')),
  ...walk(path.join(webRoot, 'tests/support'), (name) => name.endsWith('.test.mjs')),
  ...walk(path.join(webRoot, 'element-call'), (name) => name.endsWith('.test.mjs')),
].sort();

// Files that permanently mutate globals or depend on fresh ESM module singletons.
const ALWAYS_ISOLATE_CONTENT =
  /fake-indexeddb|IDBCursor\.prototype|\?case=|\?idbcase=|\?tab=|process\.cwd/;
const UNRESTORED_GLOBAL =
  /(?:globalThis\b|URL\.createObjectURL|URL\.revokeObjectURL)/;
const HAS_RESTORE = /\b(?:t\.after|afterEach|finally)\b/;
const ISOLATE_NAME = [
  'settings.test.ts',
  'roomNotificationOverrides',
  'claimBackend',
  'perf.test.ts',
  'pageStorage',
  'shownDataGuards.test.mjs',
  'hostGuards.test.mjs',
  'nameColorGuards.test.mjs',
  'signIns',
  'sessionLeft',
  'sessionRefusal',
  'diagnostics',
  'accountDataMirror',
  'backendAccountDataSource',
  'roomNotificationSync',
  'encUrlPreview',
  'movedTexts',
  'accountOverview',
  'videoVolume',
  'storedValues',
  'nameHueStore',
  'signInVerificationState',
  'lastActivePath',
  'pack-media-store.test.ts',
  'message-cache.test.ts',
  'webTransport.test.ts',
  'backend.test.ts',
  'addAccountAttempt.test.ts',
  'CallBridge.test.ts',
  'CallControl.test.ts',
  'previewCache.test.ts',
  'objectUrls.test.ts',
  'avatarImages.test.ts',
  'replica.test.ts',
  'notices.test.ts',
];

const shared = [];
const isolated = [];
for (const file of files) {
  const rel = path.relative(webRoot, file).split(path.sep).join('/');
  const text = readFileSync(file, 'utf8');
  const needsIsolation =
    ALWAYS_ISOLATE_CONTENT.test(text) ||
    ISOLATE_NAME.some((needle) => rel.includes(needle)) ||
    (UNRESTORED_GLOBAL.test(text) && !HAS_RESTORE.test(text));
  if (needsIsolation) isolated.push(rel);
  else shared.push(rel);
}

const extra = process.argv.slice(2);
const run = (args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', ...extra, ...args], {
      cwd: webRoot,
      stdio: 'inherit',
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });

const mid = Math.ceil(shared.length / 2);
const batches = [];
if (mid > 0) batches.push(run(['--test-isolation=none', ...shared.slice(0, mid)]));
if (shared.length > mid) batches.push(run(['--test-isolation=none', ...shared.slice(mid)]));
if (isolated.length > 0) batches.push(run(isolated));

const codes = await Promise.all(batches);
process.exit(codes.some((c) => c !== 0) ? 1 : 0);
