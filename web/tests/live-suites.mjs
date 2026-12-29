// Runs live browser suites against a homeserver, each with new accounts of
// its own, on dev servers that this script starts:
//
//   node tests/live-suites.mjs [suite...]
//
// It needs the backend package (`npm run backend:web`), a production build
// (`npm run build`) for the suites marked `dist`, and a Synapse that nothing
// else depends on: `DIRAC_TEST_HOMESERVER` and its registration shared secret
// in `DIRAC_TEST_REGISTRATION_SECRET`. `node scripts/test-synapse.mjs start`
// starts one and prints both.
//
// Its other arguments are those of `support/suiteRunner.mjs`. LIVE_BROWSER is
// the browser (default `chromium`), LIVE_PORT the first of the ports used, 40
// for each suite at a time (default 11000), LIVE_CONCURRENCY how many run at
// once (default 2).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { newAccounts } from './support/newAccounts.mjs';
import { readArguments, runSuites, stop, web } from './support/suiteRunner.mjs';

/**
 * The suites, with what is not as usual. `serve` is what `BACKEND_TEST_URL`
 * shows: the dev server, or with `dist` the production build. `minutes` is how
 * long one may run (15), `accounts` how many it gets (4), `browser` the only
 * one it is for.
 *
 * Not here: the calls and `web-update` (they need LiveKit and its JWT service), what a Dirac
 * server serves (`server*`, `prefetch`, `preview-videos`), `qr-sign-in` (a
 * homeserver that offers it), what compares with an older version
 * (`dm-from-v193`, `long-timeline`) and what only measures
 * (`pack-media-latency`).
 */
const SUITES = {
  'read-position': { minutes: 30 },
  'connection-flap': {},
  'message-keys-steady': { minutes: 30 },
  'add-account-reload': {},
  'ignored-quotes': {},
  members: {},
  'search-back': { minutes: 30 },
  'session-ended': {},
  'search-reload': {},
  composer: {},
  'notification-sounds': { minutes: 30 },
  'reload-history': { minutes: 30 },
  'member-sections': { minutes: 30 },
  'dm-reads': {},
  backend: {},
  'search-send': { minutes: 30 },
  'search-results-stable': { minutes: 30 },
  ipad: { minutes: 30, browser: 'webkit' },
  'search-beside': { minutes: 30 },
  'add-account': { minutes: 30 },
  verification: {},
  'read-guards': { minutes: 30 },
  unread: {},
  room: {},
  recovery: {},
  uploads: {},
  'backup-restore-large': { minutes: 45 },
  'verification-crossed': {},
  'verification-lost': {},
  bundles: {},
  'search-encrypted': {},
  'delete-account': { accounts: 8 },
  'backup-restore-resume': {},
  'verification-routes': {},
  'send-newest': {},
  notifications: {},
  inbox: {},
  'reply-fetch': {},
  'dialog-escape': {},
  'home-list': {},
  'encrypted-first-message': {},
  'plain-first-message': {},
  'media-outage': {},
  'web-update-tile': { minutes: 30, serve: 'dist' },
  spaces: {},
  crypto: {},
  'rail-touch': {},
  'quiet-sends': { serve: 'dist' },
  'search-portraits': {},
  'media-filter': {},
  'painted-reads': {},
  'backup-restore': {},
  'message-details': {},
  people: {},
  'banner-live': {},
  'strict-pictures-live': {},
  downloads: { serve: 'dist' },
  app: {},
  settings: {},
  'settings-sync': {},
  'settings-views': {},
  'reply-keys': {},
  'backup-upload-retry': {},
  'timeline-details': {},
  'timeline-gap': {},
  'home-addresses': {},
  'home-phone': {},
  'account-ownership': {},
  'account-switch': {},
  'thread-list': {},
  'room-settings': {},
  'notification-late-key': {},
  'back-button': {},
  'beside-room': {},
  'thread-gap': {},
  'swipe-reply': {},
  'kept-acts': {},
  search: {},
  'kept-lists': {},
  'kept-rows': {},
  'kept-start': {},
  'time-zone': {},
  'switch-no-flash': {},
  devtools: {},
  'edit-echo': {},
  'timeline-portraits': {},
  'opening-rows': {},
  'private-storage': { serve: 'dist' },
  'multi-account-send': {},
  'network-changed': {},
  'refusing-burst': {},
  'typing-dialogs': {},
  'share-picker': {},
  'block-mentions': {},
  senders: {},
  'name-colors': {},
  'reply-lines': {},
  join: {},
  'switch-details': {},
  'mark-read': {},
  register: {},
  'preview-revisit': {},
  'avatar-media': {},
  packs: {},
  'worker-gone': {},
  'held-message': {},
  'first-paint': { serve: 'dist' },
  'start-again': { serve: 'dist' },
  frames: { serve: 'dist' },
  openers: { serve: 'dist' },
};

const browser = process.env.LIVE_BROWSER ?? 'chromium';
const firstPort = Number(process.env.LIVE_PORT ?? 11_000);
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const secret = process.env.DIRAC_TEST_REGISTRATION_SECRET;

const args = readArguments(Object.keys(SUITES));
if (!homeserver || !secret) {
  console.error('DIRAC_TEST_HOMESERVER and DIRAC_TEST_REGISTRATION_SECRET are not set');
  process.exit(2);
}

/** Waits until the server that `child` runs answers at `url`. */
const answers = async (child, url, output) => {
  const until = Date.now() + 120_000;
  while (child.exitCode === null && Date.now() < until) {
    // eslint-disable-next-line no-await-in-loop
    if (
      await fetch(url).then(
        ({ ok }) => ok,
        () => false
      )
    )
      return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  throw new Error(`Nothing answered at ${url}:\n${output()}`);
};

/** The servers of one worker, each started when a suite first needs it. */
const servers = new Map();
const serverAt = (kind, port) => {
  if (!servers.has(port)) {
    const child = spawn(process.execPath, ['tests/support/webServer.mjs', kind, String(port)], {
      cwd: web,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const hear = (chunk) => {
      output = (output + chunk).slice(-4000);
    };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    const page = kind === 'dev' ? '/tests/backend.html' : '/';
    const url = `http://127.0.0.1:${port}`;
    servers.set(port, { child, url: answers(child, url + page, () => output).then(() => url) });
  }
  return servers.get(port).url;
};

await runSuites(args, {
  kind: 'live',
  suites: args.asked.length > 0 ? args.asked : Object.keys(SUITES),
  browser,
  concurrency: Math.max(1, Number(process.env.LIVE_CONCURRENCY ?? 2)),
  times: 'live-times.json',
  secondsUntilStopped: (name) => (SUITES[name].minutes ?? 15) * 60,
  start: async (planned) => {
    if (planned.some((name) => SUITES[name].serve) && !fs.existsSync(path.join(web, 'dist'))) {
      throw new Error('No production build in dist: npm run build');
    }
    return {
      env: async (name, worker) => {
        const { accounts = 4, serve = 'dev', browser: only } = SUITES[name];
        const port = firstPort + 40 * worker;
        const url = await serverAt(serve, serve === 'dev' ? port : port + 20);
        const engine = only ?? browser;
        return {
          BACKEND_TEST_URL: url,
          BACKEND_TEST_BROWSER: engine,
          AVATAR_TEST_URL: url,
          AVATAR_TEST_BROWSER: engine,
          DIRAC_TEST_ACCOUNTS: JSON.stringify(await newAccounts(homeserver, secret, accounts)),
          DIRAC_VIEW: 'web',
          // The ports of what a suite starts itself.
          PORT: String(port),
          DIRAC_WEB_PORT: String(port + 8),
          WEB_UPDATE_TEST_PORT: String(port + 10),
          FIRST_PAINT_PORT: String(port + 14),
          FRAMES_PORT: String(port + 16),
          // And the port after it.
          OPENERS_PORT: String(port + 18),
        };
      },
      close: async () => {
        await Promise.all([...servers.values()].map(({ child }) => stop(child)));
      },
    };
  },
});
