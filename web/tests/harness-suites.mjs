// Runs the harness suites that need no homeserver and no backend package,
// one after another, against one Vite dev server that this script starts.
// CI runs it; it is also the quickest way to run them all by hand:
//
//   node tests/harness-suites.mjs [suite...]
//
// HARNESS_BROWSER is the browser channel for every suite (default `msedge`;
// `chrome`, or `chromium` for Playwright's own build). HARNESS_PORT is the dev
// server's port (default 8099). Exits non-zero when a suite fails.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

/** Each suite, and the prefix of its `*_TEST_URL` and `*_TEST_BROWSER` variables. */
const SUITES = {
  'message-edit': 'EDITOR',
  editor: 'EDITOR',
  'notification-highlights': 'NOTIFICATION',
  'pack-management': 'PACK',
  'pack-media': 'PACK',
  'sticker-animation': 'PACK',
  'animation-review': 'PACK',
  'settings-navigation': 'SETTINGS_NAV',
  'timeline-touch': 'TOUCH',
  'mobile-surfaces': 'MOBILE_SURFACES',
  'emoji-preview': 'EMOJI_PREVIEW',
  'client-layout': 'CLIENT_LAYOUT',
  'error-boundaries': 'ERROR_BOUNDARY',
  'emoji-usage': 'EMOJI',
  'login-switch': 'LOGIN',
  'uia-fallback': 'UIA',
};

/**
 * Suites that fail until a change outside them lands, with what they wait
 * for. They run only when named; remove a line when its change is in.
 */
const WAITING = {
  'notification-highlights': 'the backend NotificationTextProvider',
  'emoji-preview': 'the fix to getMessageEmojis, which tests nodes with instanceof Element,',
};

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.HARNESS_PORT ?? 8099);
const browser = process.env.HARNESS_BROWSER ?? 'msedge';
const asked = process.argv.slice(2);
const unknown = asked.filter((name) => !(name in SUITES));
if (unknown.length > 0) {
  console.error(`Not a harness suite here: ${unknown.join(', ')}`);
  process.exit(2);
}
const suites = asked.length > 0 ? asked : Object.keys(SUITES).filter((name) => !WAITING[name]);
if (asked.length === 0) {
  for (const [name, reason] of Object.entries(WAITING)) {
    console.log(`Skipping ${name} until ${reason} lands.`);
  }
}

const server = await createServer({
  root: web,
  configFile: path.join(web, 'vite.config.js'),
  logLevel: 'warn',
  server: { host: '127.0.0.1', port, strictPort: true },
  // Every harness page is an entry, so the server finds their dependencies
  // when it starts instead of reloading a page that a suite has open.
  optimizeDeps: { entries: ['tests/*.html'] },
});
await server.listen();
const base = `http://127.0.0.1:${port}`;

/** Runs one suite with its output passed through; resolves to its exit code. */
const run = (name) =>
  new Promise((resolve) => {
    const prefix = SUITES[name];
    const child = spawn(process.execPath, [path.join('tests', `${name}.browser.mjs`)], {
      cwd: web,
      stdio: 'inherit',
      env: {
        ...process.env,
        [`${prefix}_TEST_URL`]: base,
        [`${prefix}_TEST_BROWSER`]: browser,
      },
    });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });

const failed = [];
try {
  for (const name of suites) {
    console.log(`\n=== ${name}`);
    const started = Date.now();
    const code = await run(name);
    const seconds = Math.round((Date.now() - started) / 1000);
    if (code === 0) {
      console.log(`=== ${name}: passed (${seconds} s)`);
    } else {
      console.log(`=== ${name}: FAILED with exit code ${code} (${seconds} s)`);
      failed.push(name);
    }
  }
} finally {
  await server.close();
}

console.log(
  `\n${suites.length - failed.length} of ${suites.length} harness suites passed` +
    (failed.length > 0 ? `; failed: ${failed.join(', ')}` : '')
);
process.exit(failed.length > 0 ? 1 : 0);
