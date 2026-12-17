// Runs the harness suites that need no homeserver and no backend package,
// one after another, against one Vite dev server that this script starts.
// CI runs it; it is also the quickest way to run them all by hand:
//
//   node tests/harness-suites.mjs [suite...]
//
// HARNESS_BROWSER is the browser channel for every suite (default `msedge`;
// `chrome`, or `chromium` for Playwright's own build). HARNESS_PORT is the dev
// server's port (default 8099). HARNESS_SUITE_SECONDS is how long one suite
// may run before it is stopped and failed (default 300). Exits non-zero when
// a suite fails.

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
  'top-banner': 'TOP_BANNER',
  'error-boundaries': 'ERROR_BOUNDARY',
  'emoji-usage': 'EMOJI',
  'login-switch': 'LOGIN',
  'sign-out': 'SIGN_OUT',
  'uia-fallback': 'UIA',
  'search-settings': 'SEARCH_SETTINGS',
  'recent-mentions': 'MENTIONS',
  'indexed-mentions': 'MENTIONS',
  'mentions-blocking': 'MENTIONS',
  'crypto-dialogs': 'CRYPTO_DIALOGS',
  'phone-pages': 'CRYPTO_DIALOGS',
  'sign-in-request': 'CRYPTO_DIALOGS',
  'call-share': 'CALL_SHARE',
  'qr-sign-in-steps': 'QR_STEPS',
};

/**
 * Suites that fail until a change outside them lands, with what they wait
 * for. They run only when named; remove a line when its change is in.
 */
const WAITING = {};

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.HARNESS_PORT ?? 8099);
const browser = process.env.HARNESS_BROWSER ?? 'msedge';
/** How long one suite may run before it is stopped and counted as failed. */
const deadline = Number(process.env.HARNESS_SUITE_SECONDS ?? 300) * 1000;
const asked = process.argv.slice(2);
const unknown = asked.filter((name) => !Object.hasOwn(SUITES, name));
if (unknown.length > 0) {
  console.error(`Not a harness suite here: ${unknown.join(', ')}`);
  process.exit(2);
}
const suites =
  asked.length > 0 ? asked : Object.keys(SUITES).filter((name) => !Object.hasOwn(WAITING, name));
const skipped = Object.entries(WAITING).filter(([name]) => !suites.includes(name));
for (const [name, reason] of skipped) {
  console.log(`Skipping ${name} until ${reason} lands.`);
}

const windows = process.platform === 'win32';
/** The suite running now, to stop with everything it started. */
let current;
const signal = (child, name) => {
  try {
    process.kill(-child.pid, name);
  } catch {
    child.kill(name);
  }
};
/**
 * Stops a suite and its browser; resolves once the suite has exited.
 * Elsewhere than on Windows each suite leads a process group of its own.
 * The browser has a group of its own too, which Playwright closes when its
 * process is told to stop, so the group is asked first and killed only if it
 * is still there after a while.
 */
const stop = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    if (windows) {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      return;
    }
    signal(child, 'SIGTERM');
    const kill = setTimeout(() => signal(child, 'SIGKILL'), 5000);
    child.once('exit', () => clearTimeout(kill));
  });
let server;
/** The signal that stopped the run, if one did. */
let stoppedBy;
for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, async () => {
    if (stoppedBy) return;
    stoppedBy = name;
    console.log(`\nStopped by ${name}.`);
    if (current) await stop(current);
    await server?.close();
    process.exit(name === 'SIGINT' ? 130 : 143);
  });
}

/**
 * Runs one suite with its output passed through; resolves to how it ended:
 * its exit code, or a description of why it did not finish.
 */
const run = (name, base) =>
  new Promise((resolve) => {
    const prefix = SUITES[name];
    const child = spawn(process.execPath, [path.join('tests', `${name}.browser.mjs`)], {
      cwd: web,
      stdio: 'inherit',
      detached: !windows,
      env: {
        ...process.env,
        [`${prefix}_TEST_URL`]: base,
        [`${prefix}_TEST_BROWSER`]: browser,
      },
    });
    current = child;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
    }, deadline);
    const finish = (result) => {
      clearTimeout(timer);
      current = undefined;
      resolve(result);
    };
    child.on('error', (error) => finish(`could not start: ${error.message}`));
    child.on('exit', (code, signal) => {
      if (timedOut) finish(`stopped after ${deadline / 1000} s`);
      else if (signal) finish(`killed by ${signal}`);
      else finish(code);
    });
  });

const failed = [];
server = await createServer({
  root: web,
  configFile: path.join(web, 'vite.config.js'),
  logLevel: 'warn',
  server: { host: '127.0.0.1', port, strictPort: true },
  // Every harness page is an entry, so the server finds their dependencies
  // when it starts instead of reloading a page that a suite has open.
  optimizeDeps: { entries: ['tests/*.html'] },
});
try {
  await server.listen();
  const base = `http://127.0.0.1:${port}`;
  for (const name of suites) {
    console.log(`\n=== ${name}`);
    const started = Date.now();
    const result = await run(name, base);
    // The signal handler ends the run; this suite was stopped by it.
    if (stoppedBy) await new Promise(() => {});
    const seconds = Math.round((Date.now() - started) / 1000);
    if (result === 0) {
      console.log(`=== ${name}: passed (${seconds} s)`);
    } else {
      const why = typeof result === 'number' ? `with exit code ${result}` : result;
      console.log(`=== ${name}: FAILED ${why} (${seconds} s)`);
      failed.push(name);
    }
  }
} finally {
  await server.close();
}

console.log(
  `\n${suites.length - failed.length} of ${suites.length} harness suites passed` +
    (failed.length > 0 ? `; failed: ${failed.join(', ')}` : '') +
    (skipped.length > 0
      ? `; waiting: ${skipped.map(([name, reason]) => `${name} (for ${reason})`).join(', ')}`
      : '')
);
process.exit(failed.length > 0 ? 1 : 0);
