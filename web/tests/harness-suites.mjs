// Runs the harness suites that need no homeserver and no backend package,
// against one Vite dev server and one shared Playwright browser server that
// this script starts.
// CI runs it; it is also the quickest way to run them all by hand:
//
//   node tests/harness-suites.mjs [suite...]
//
// HARNESS_BROWSER is the browser channel for every suite (default `msedge`;
// `chrome`, or `chromium`, `firefox` and `webkit` for Playwright's own builds;
// in the last two the few steps that need Chromium's protocol are left out,
// each with a SKIP line). HARNESS_PORT is the dev
// server's port (default 8099). HARNESS_CONCURRENCY sets how many suites run
// concurrently (default min(4, CPUs)). HARNESS_SUITE_SECONDS is how long one
// suite may run before it is stopped and failed (default 300, in Firefox and
// WebKit 900). Exits non-zero
// when a suite fails.

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveHarnesses } from './support/harnessBuild.mjs';

/**
 * Each suite, its `*_TEST_URL`/`*_TEST_BROWSER` prefix, and the harness HTML
 * entries it loads. Heavier suites come first so concurrent workers finish
 * together instead of idling behind one straggler. Those that open many pages
 * at once (page-addresses, icon-button-names, hooks, shared-helpers) stand
 * apart from each other: together they leave the pages of the other suites no processor to
 * load with. With `development` its pages run React's development build: only
 * there does strict mode mount everything twice.
 */
const SUITES = {
  preferences: { prefix: 'PREFERENCES', html: ['tests/preferences.html'] },
  'preferences-account': { prefix: 'PREFERENCES_ACCOUNT', html: ['tests/preferences.html'] },
  'preferences-rooms': { prefix: 'PREFERENCES_ROOMS', html: ['tests/preferences.html'] },
  'preferences-narrow': { prefix: 'PREFERENCES_NARROW', html: ['tests/preferences.html'] },
  'preferences-kept': { prefix: 'PREFERENCES_KEPT', html: ['tests/preferences.html'] },
  'page-addresses': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  'space-rooms': { prefix: 'SPACE_ROOMS', html: ['tests/space-rooms.html'] },
  // The box opens in the page of a space, which it shares its world with.
  'create-room': { prefix: 'CREATE_ROOM', html: ['tests/space-rooms.html'] },
  'crypto-dialogs': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'message-markdown': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'slash-commands': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  calls: { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-kept': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-ringing': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-phone': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-kept': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-keys': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-open': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-place': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-read': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-sent': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-timeline-window': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-phone': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-messages': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-row': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-refusals': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-polls': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-media': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-sound': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-viewer': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-previews': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-pdf': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-rooms': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-lists': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-rail': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-switch': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-header': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-mentions': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-pins': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-dialogs': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-members': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'notifications-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'invites-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'profile-card': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'new-chat': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'start-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-drafts': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-files': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-looks': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-sends': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  christmas: { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'settings-ways': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'settings-layout': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'icon-button-names': {
    prefix: 'ICON_NAMES',
    html: [
      'tests/mobile-surfaces.html',
      'tests/call-share.html',
      'tests/copy-chat-log.html',
      'tests/message-edit.html',
      'tests/pack-media.html',
      'tests/pack-management.html',
      'tests/crypto-dialogs.html',
      'tests/recent-mentions.html',
      'tests/login-switch.html',
      'tests/sign-out.html',
      'tests/room-dialogs.html',
      'tests/preferences.html',
      'tests/main-view.html',
      'tests/client-pages.html',
      'tests/qr-sign-in.html',
      'tests/top-banner.html',
    ],
  },
  'device-settings': { prefix: 'DEVICE_SETTINGS', html: ['tests/device-settings.html'] },
  'mobile-surfaces': { prefix: 'MOBILE_SURFACES', html: ['tests/mobile-surfaces.html'] },
  'explore-rooms': { prefix: 'EXPLORE_ROOMS', html: ['tests/explore-rooms.html'] },
  'search-filters': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'search-pick': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'settings-questions': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'pack-media': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'call-layers': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  hooks: { prefix: 'HOOKS', html: ['tests/hooks.html'], development: true },
  'near-viewport': { prefix: 'NEAR_VIEWPORT', html: ['tests/near-viewport.html'] },
  'inline-preview': { prefix: 'INLINE_PREVIEW', html: ['tests/inline-preview.html'] },
  'settings-navigation': {
    prefix: 'SETTINGS_NAV',
    html: ['tests/settings-navigation.html'],
  },
  'editor-completions': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-keys': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-looks': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-toolbar': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'emoji-board': { prefix: 'EMOJI_BOARD', html: ['tests/emoji-board.html'] },
  'main-view-find': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'emoji-board-looks': { prefix: 'EMOJI_BOARD', html: ['tests/emoji-board.html'] },
  'quick-switcher': { prefix: 'QUICK_SWITCHER', html: ['tests/quick-switcher.html'] },
  editor: { prefix: 'EDITOR', html: ['tests/editor.html'] },
  'editor-caret': { prefix: 'EDITOR', html: ['tests/editor.html'] },
  'shared-helpers': { prefix: 'SHARED_HELPERS', html: ['tests/shared-helpers.html'] },
  'received-pictures': { prefix: 'RECEIVED_PICTURES', html: ['tests/received-pictures.html'] },
  'message-edit': { prefix: 'EDITOR', html: ['tests/message-edit.html'] },
  'pack-changes': { prefix: 'PACK', html: ['tests/pack-management.html'] },
  'pack-management': { prefix: 'PACK', html: ['tests/pack-management.html'] },
  'phone-pages': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'sign-in-request': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'qr-sign-in-steps': { prefix: 'QR_STEPS', html: ['tests/qr-sign-in.html'] },
  'animation-review': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'emoji-preview': { prefix: 'EMOJI_PREVIEW', html: ['tests/emoji-preview.html'] },
  'sign-out': { prefix: 'SIGN_OUT', html: ['tests/sign-out.html'] },
  'recent-mentions': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'indexed-mentions': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'mentions-blocking': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'room-display-name': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'card-parts': { prefix: 'CARD_PARTS', html: ['tests/card-parts.html'] },
  'page-parts': { prefix: 'PAGE_PARTS', html: ['tests/page-parts.html'] },
  'top-banner': { prefix: 'TOP_BANNER', html: ['tests/top-banner.html'] },
  'notification-highlights': {
    prefix: 'NOTIFICATION',
    html: ['tests/notification-highlights.html'],
  },
  'sticker-animation': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'code-blocks': { prefix: 'CODE_BLOCKS', html: ['tests/code-blocks.html'] },
  'timeline-touch': { prefix: 'TOUCH', html: ['tests/timeline-touch.html'] },
  'client-layout': { prefix: 'CLIENT_LAYOUT', html: ['tests/client-layout.html'] },
  'error-boundaries': { prefix: 'ERROR_BOUNDARY', html: ['tests/error-boundaries.html'] },
  'lazy-frames': { prefix: 'LAZY_FRAMES', html: ['tests/lazy-frames.html'] },
  licenses: { prefix: 'LICENSES', html: ['tests/licenses.html'] },
  'uia-fallback': {
    prefix: 'UIA',
    html: ['tests/uia-fallback.html', 'tests/uia-fallback-page.html'],
  },
  'call-share': { prefix: 'CALL_SHARE', html: ['tests/call-share.html'] },
  'emoji-usage': { prefix: 'EMOJI', html: ['tests/emoji-usage.html'] },
  'login-switch': { prefix: 'LOGIN', html: ['tests/login-switch.html'] },
  'message-html': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'message-text': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'copy-chat-log': { prefix: 'COPY_LOG', html: ['tests/copy-chat-log.html'] },
  'shared-state': { prefix: 'SHARED_STATE', html: ['tests/shared-state.html'] },
  'room-menus': { prefix: 'ROOM_OPTIONS', html: ['tests/room-options.html'] },
};

/**
 * Suites that fail until a change outside them lands, with what they wait
 * for. They run only when named; remove a line when its change is in.
 */
const WAITING = {};

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.HARNESS_PORT ?? 8099);
const browser = process.env.HARNESS_BROWSER ?? 'msedge';
const concurrency = Math.max(
  1,
  Number(process.env.HARNESS_CONCURRENCY ?? Math.min(4, os.availableParallelism()))
);
/** How long one suite may run before it is stopped and counted as failed. */
const deadline =
  Number(process.env.HARNESS_SUITE_SECONDS ?? (/^(firefox|webkit)$/.test(browser) ? 900 : 300)) *
  1000;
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
/** The suites running now, to stop with everything they started. */
const active = new Set();
const signal = (child, name) => {
  try {
    process.kill(-child.pid, name);
  } catch {
    child.kill(name);
  }
};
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
let browserServer;
let stoppedBy;
for (const name of ['SIGINT', 'SIGTERM']) {
  process.on(name, async () => {
    if (stoppedBy) return;
    stoppedBy = name;
    console.log(`\nStopped by ${name}.`);
    await Promise.all([...active].map(stop));
    await browserServer?.close();
    await server?.close();
    process.exit(name === 'SIGINT' ? 130 : 143);
  });
}

const engines = { chromium, firefox, webkit };
const launchSharedBrowser = async () => {
  const engine = engines[browser] ?? chromium;
  const isChromium = engine === chromium;
  const launchOpts = {
    headless: true,
    ...(engines[browser] ? {} : { channel: browser }),
    ...(isChromium
      ? {
          args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        }
      : {}),
  };
  return engine.launchServer(launchOpts);
};

/**
 * Runs one suite, buffering output when concurrent so logs stay readable;
 * resolves to { result, output }.
 */
const run = (name, base, wsEndpoint, bufferOutput) =>
  new Promise((resolve) => {
    const { prefix } = SUITES[name];
    const child = spawn(process.execPath, [path.join('tests', `${name}.browser.mjs`)], {
      cwd: web,
      stdio: bufferOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      detached: !windows,
      env: {
        ...process.env,
        [`${prefix}_TEST_URL`]: base,
        [`${prefix}_TEST_BROWSER`]: browser,
        HARNESS_BROWSER_WS: wsEndpoint,
      },
    });
    active.add(child);
    let output = '';
    if (bufferOutput) {
      child.stdout?.on('data', (chunk) => {
        output += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => {
        output += chunk.toString();
      });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
    }, deadline);
    const finish = (result) => {
      clearTimeout(timer);
      active.delete(child);
      resolve({ result, output });
    };
    child.on('error', (error) => finish(`could not start: ${error.message}`));
    child.on('exit', (code, sig) => {
      if (timedOut) finish(`stopped after ${deadline / 1000} s`);
      else if (sig) finish(`killed by ${sig}`);
      else finish(code);
    });
  });

/** The pages of the requested suites that want this build of React. */
const pagesOf = (development) => [
  ...new Set(
    suites
      .filter((name) => !!SUITES[name].development === development)
      .flatMap((name) => SUITES[name].html)
  ),
];

const failed = [];
const [builtServer, shared] = await Promise.all([
  serveHarnesses(web, pagesOf(false), port, pagesOf(true)),
  launchSharedBrowser(),
]);
server = builtServer;
browserServer = shared;
try {
  const base = `http://127.0.0.1:${port}`;
  const wsEndpoint = browserServer.wsEndpoint();
  const workers = Math.min(concurrency, suites.length);
  const bufferOutput = workers > 1;
  let next = 0;

  const worker = async () => {
    while (next < suites.length && !stoppedBy) {
      const name = suites[next];
      next += 1;
      if (!bufferOutput) console.log(`\n=== ${name}`);
      const started = Date.now();
      // eslint-disable-next-line no-await-in-loop
      const { result, output } = await run(name, base, wsEndpoint, bufferOutput);
      if (stoppedBy) return;
      const seconds = Math.round((Date.now() - started) / 1000);
      if (bufferOutput) {
        console.log(`\n=== ${name}`);
        if (output) process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
      }
      if (result === 0) {
        console.log(`=== ${name}: passed (${seconds} s)`);
      } else {
        const why = typeof result === 'number' ? `with exit code ${result}` : result;
        console.log(`=== ${name}: FAILED ${why} (${seconds} s)`);
        failed.push(name);
      }
    }
  };

  await Promise.all(Array.from({ length: workers }, worker));
} finally {
  await browserServer?.close();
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
