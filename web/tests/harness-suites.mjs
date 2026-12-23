// Runs the harness suites that need no homeserver and no backend package,
// against one Vite dev server and one shared Playwright browser server that
// this script starts.
// CI runs it; it is also the quickest way to run them all by hand:
//
//   node tests/harness-suites.mjs [suite...]
//
// HARNESS_BROWSER is the browser channel for every suite (default `msedge`;
// `chrome`, or `chromium` for Playwright's own build). HARNESS_PORT is the dev
// server's port (default 8099). HARNESS_CONCURRENCY sets how many suites run
// concurrently (default min(4, CPUs)). HARNESS_SUITE_SECONDS is how long one
// suite may run before it is stopped and failed (default 300). Exits non-zero
// when a suite fails.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wasm } from '@rollup/plugin-wasm';
import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';
import react from '@vitejs/plugin-react';
import { chromium, firefox, webkit } from 'playwright-core';
import { build } from 'vite';
import { compiledEmojiData } from '../emojiDataPlugin.mjs';
import { touchHover } from '../touchHover.mjs';

/**
 * Each suite, its `*_TEST_URL`/`*_TEST_BROWSER` prefix, and the harness HTML
 * entries it loads. Heavier suites come first so concurrent workers finish
 * together instead of idling behind one straggler. With `development` its
 * pages run React's development build: only there does strict mode mount
 * everything twice.
 */
const SUITES = {
  'crypto-dialogs': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'main-view-timeline': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-phone': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-messages': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-rooms': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-switch': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-header': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-dialogs': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-members': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  christmas: { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'device-settings': { prefix: 'DEVICE_SETTINGS', html: ['tests/device-settings.html'] },
  'mobile-surfaces': { prefix: 'MOBILE_SURFACES', html: ['tests/mobile-surfaces.html'] },
  'search-settings': { prefix: 'SEARCH_SETTINGS', html: ['tests/search-settings.html'] },
  'settings-stored': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'settings-sent': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'settings-questions': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'settings-desktop': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'pack-media': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'near-viewport': { prefix: 'NEAR_VIEWPORT', html: ['tests/near-viewport.html'] },
  'shared-helpers': { prefix: 'SHARED_HELPERS', html: ['tests/shared-helpers.html'] },
  'inline-preview': { prefix: 'INLINE_PREVIEW', html: ['tests/inline-preview.html'] },
  'settings-navigation': {
    prefix: 'SETTINGS_NAV',
    html: ['tests/settings-navigation.html'],
  },
  editor: { prefix: 'EDITOR', html: ['tests/editor.html'] },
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
  'call-layers': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  'page-addresses': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  'emoji-usage': { prefix: 'EMOJI', html: ['tests/emoji-usage.html'] },
  'login-switch': { prefix: 'LOGIN', html: ['tests/login-switch.html'] },
  'message-markdown': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'message-html': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'slash-commands': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'copy-chat-log': { prefix: 'COPY_LOG', html: ['tests/copy-chat-log.html'] },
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
      'tests/search-settings.html',
      'tests/recent-mentions.html',
      'tests/login-switch.html',
      'tests/sign-out.html',
      'tests/settings-pages.html',
    ],
  },
  hooks: { prefix: 'HOOKS', html: ['tests/hooks.html'], development: true },
  'shared-state': { prefix: 'SHARED_STATE', html: ['tests/shared-state.html'] },
  'room-general': { prefix: 'ROOM_OPTIONS', html: ['tests/room-options.html'] },
  'room-permissions': { prefix: 'ROOM_OPTIONS', html: ['tests/room-options.html'] },
  'room-tools': { prefix: 'ROOM_OPTIONS', html: ['tests/room-options.html'] },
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

const CONTENT_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.ogg', 'audio/ogg'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
]);

/** Bundles the pages of the requested suites that want this build of React. */
const buildHarnesses = async (development) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(web, 'package.json'), 'utf8'));
  const pages = suites
    .filter((name) => !!SUITES[name].development === development)
    .flatMap((name) => SUITES[name].html);
  const htmlInputs = [...new Set(pages)].map((rel) => path.join(web, rel));
  if (htmlInputs.length === 0) return [];
  const built = await build({
    configFile: false,
    root: web,
    publicDir: false,
    logLevel: 'error',
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __APP_COMMIT__: JSON.stringify(''),
      ...(development && { 'process.env.NODE_ENV': JSON.stringify('development') }),
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        {
          find: /^.*\/backend\/webTransport$/,
          replacement: path.join(web, 'src/backend/webTransport.app.ts'),
        },
      ],
    },
    css: { postcss: { plugins: [touchHover()] } },
    plugins: [compiledEmojiData(), vanillaExtractPlugin({ identifiers: 'debug' }), wasm(), react()],
    build: {
      write: false,
      minify: false,
      cssMinify: false,
      copyPublicDir: false,
      rolldownOptions: {
        input: htmlInputs,
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'folds-style',
                test: /folds[\\/]dist[\\/]style\.css$/,
                priority: 20,
              },
            ],
          },
        },
        transform: {
          inject: {
            Buffer: ['buffer', 'Buffer'],
          },
        },
      },
    },
    worker: { format: 'es' },
  });
  return Array.isArray(built) ? built : [built];
};

/**
 * Bundles the requested harness HTML pages once in memory and serves them as
 * static assets with long-lived caching on hashed chunks, avoiding per-navigation
 * unbundled ESM overhead and dev-server reloads.
 */
const buildAndServeHarnesses = async () => {
  const built = await Promise.all([buildHarnesses(false), buildHarnesses(true)]);
  const memory = new Map();
  for (const bundle of built.flat()) {
    if (!('output' in bundle)) continue;
    for (const entry of bundle.output) {
      let source = entry.type === 'asset' ? entry.source : entry.code;
      // Ensure base design-system styles load before app overrides regardless of
      // multi-entry CSS chunk ordering.
      if (entry.fileName.endsWith('.html') && typeof source === 'string') {
        const links = [...source.matchAll(/<link\s+rel="stylesheet"[^>]*>/g)];
        const foldsLink = links.find((m) => m[0].includes('folds-style'));
        if (foldsLink && links[0] && foldsLink[0] !== links[0][0]) {
          source = source.replace(foldsLink[0], '');
          source = source.replace(links[0][0], `${foldsLink[0]}\n    ${links[0][0]}`);
        }
      }
      memory.set(
        entry.fileName,
        typeof source === 'string' ? Buffer.from(source) : Buffer.from(source)
      );
    }
  }
  const httpServer = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    const rel = decodeURIComponent(pathname.replace(/^\/+/, ''));
    const contentType =
      CONTENT_TYPES.get(path.extname(rel).toLowerCase()) ?? 'application/octet-stream';
    const inMemory = memory.get(rel);
    if (inMemory) {
      const cache = rel.startsWith('assets/') ? 'public, max-age=3600, immutable' : 'no-cache';
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cache });
      res.end(inMemory);
      return;
    }
    for (const candidate of [path.join(web, 'public', rel), path.join(web, rel)]) {
      const resolved = path.resolve(candidate);
      if (!resolved.startsWith(web + path.sep)) continue;
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=3600',
        });
        res.end(fs.readFileSync(resolved));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  return {
    close: () => new Promise((resolve) => httpServer.close(() => resolve(undefined))),
  };
};

const failed = [];
const [builtServer, shared] = await Promise.all([buildAndServeHarnesses(), launchSharedBrowser()]);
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
