// The first frames of the client are in the theme it opens in: with the OS
// in light or dark mode, and with no saved choice, a saved Light or Dark
// (also the retired Silver and Butter), followed or chosen outright. Runs a
// build (`npm run build` first) behind the headers its host sends, so the
// first-paint script in index.html runs under the deployed script policy.
// Needs no homeserver.
//
// Each case samples, on every animation frame from the start of the
// document, the color on screen at the window's corner and center (the
// first ancestor with a background of the element there). Every sample must
// be of the expected theme: light colors in Light, dark ones in Dark. The
// same check runs with the app's scripts held back, so the frames before any
// module loads are measured on their own, and once with the first-paint
// script removed as well: the page's own style then follows the OS.

import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';

const port = Number(process.env.FIRST_PAINT_PORT ?? 8094);
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const app = `http://127.0.0.1:${port}`;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const stop = await serveDist(dist, port);
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

/** Light and Dark backgrounds of the page (`color.Background.Container`). */
const PAGE = { light: [247, 247, 247], dark: [28, 28, 28] };

/** Runs in the page before any of its own scripts: records every frame. */
function sampleFrames(settings) {
  if (settings !== null) localStorage.setItem('settings', settings);
  const frames = [];
  window.firstPaintFrames = frames;
  const visible = (x, y) => {
    let element = document.elementFromPoint(x, y) ?? document.documentElement;
    while (element) {
      const color = getComputedStyle(element).backgroundColor;
      if (color && color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color)) return color;
      element = element.parentElement;
    }
    return 'none';
  };
  const sample = (time) => {
    if (document.documentElement) {
      frames.push({
        time,
        corner: visible(2, 2),
        center: visible(window.innerWidth / 2, window.innerHeight / 2),
      });
    }
    if (frames.length < 240) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

const channels = (color) =>
  color
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number) ?? [];
/** Relative luminance, 0 (black) to 1 (white). */
const luminance = ([r, g, b]) => {
  const linear = (value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};
const inTheme = (theme, color) => {
  if (color === 'none') return false;
  const light = luminance(channels(color)) > 0.5;
  return theme === 'light' ? light : !light;
};

/** The color of one pixel of a 1x1 PNG screenshot. */
const pixel = (png) => {
  let offset = 8;
  const data = [];
  let colorType = 0;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const body = png.subarray(offset + 8, offset + 8 + length);
    // eslint-disable-next-line prefer-destructuring
    if (type === 'IHDR') colorType = body[9];
    if (type === 'IDAT') data.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  assert.ok(colorType === 2 || colorType === 6, `unexpected PNG color type ${colorType}`);
  // One scanline: the filter byte, then the pixel.
  return [raw[1], raw[2], raw[3]];
};

const withoutBootstrap = (html) => {
  const stripped = html.replace(/<script id="theme-bootstrap">[\s\S]*?<\/script>/, '');
  assert.notEqual(stripped, html, 'index.html has no first-paint script to remove');
  return stripped;
};

/**
 * Opens the client in a fresh profile and returns its sampled frames and,
 * with the app held back, the pixel at the corner once the page has loaded.
 */
const open = async ({ os, settings = undefined, holdApp = false, stripBootstrap = false }) => {
  const context = await browser.newContext({
    colorScheme: os,
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(
    sampleFrames,
    settings === undefined ? null : JSON.stringify(settings)
  );
  // The sign-in page asks the homeserver it offers.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: ['suite.example'],
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  if (holdApp) {
    await context.route(/\/static\/.*\.(js|wasm)$/, (route) => route.abort());
    // Without it the page does not load itself again for the scripts it lost.
    await context.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', { value: null });
    });
  }
  if (stripBootstrap) {
    await context.route(
      (url) => url.origin === app && !/\.\w+$/.test(url.pathname),
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, body: withoutBootstrap(await response.text()) });
      }
    );
  }
  const page = await context.newPage();
  const errors = [];
  page.on('console', (message) => {
    // A refused inline script is reported on the console.
    if (/Content Security Policy|Content-Security-Policy/i.test(message.text())) {
      errors.push(message.text());
    }
  });
  await page.goto(`${app}/`, { waitUntil: 'load' });
  if (holdApp) {
    await page.waitForTimeout(300);
  } else {
    // Until the app shows something of its own, and a moment after.
    await page.waitForFunction(() => document.getElementById('root')?.childElementCount, null, {
      timeout: 30_000,
    });
    await page.waitForTimeout(1000);
  }
  const frames = await page.evaluate(() => window.firstPaintFrames);
  const corner = holdApp
    ? pixel(await page.screenshot({ clip: { x: 2, y: 2, width: 1, height: 1 } }))
    : undefined;
  const rootClass = await page.evaluate(() => document.documentElement.className);
  await context.close();
  return { frames, corner, rootClass, errors };
};

const CASES = [
  { name: 'OS light, nothing saved', os: 'light', theme: 'light' },
  { name: 'OS dark, nothing saved', os: 'dark', theme: 'dark' },
  {
    name: 'OS light, Dark chosen',
    os: 'light',
    settings: { useSystemTheme: false, themeId: 'dark-theme' },
    theme: 'dark',
  },
  {
    name: 'OS dark, Light chosen',
    os: 'dark',
    settings: { useSystemTheme: false, themeId: 'light-theme' },
    theme: 'light',
  },
  {
    name: 'OS light, following it with Dark saved for light mode',
    os: 'light',
    settings: { useSystemTheme: true, lightThemeId: 'dark-theme' },
    theme: 'dark',
  },
  {
    name: 'OS dark, following it with Light saved for dark mode',
    os: 'dark',
    settings: { useSystemTheme: true, darkThemeId: 'light-theme' },
    theme: 'light',
  },
  {
    name: 'OS dark, retired Silver chosen',
    os: 'dark',
    settings: { useSystemTheme: false, themeId: 'silver-theme' },
    theme: 'light',
  },
  {
    name: 'OS light, retired Butter chosen',
    os: 'light',
    settings: { useSystemTheme: false, themeId: 'butter-theme' },
    theme: 'dark',
  },
];

const check = (label, theme, { frames, errors }) => {
  assert.deepEqual(errors, [], `${label}: the script policy refused a script`);
  assert.ok(frames.length > 0, `${label}: no frame was sampled`);
  const wrong = frames.filter(
    (frame) => !inTheme(theme, frame.corner) || !inTheme(theme, frame.center)
  );
  assert.deepEqual(
    wrong.slice(0, 3),
    [],
    `${label}: ${wrong.length} of ${frames.length} frames are not ${theme}`
  );
};

try {
  // eslint-disable-next-line no-restricted-syntax
  for (const { name, os, settings, theme } of CASES) {
    // eslint-disable-next-line no-await-in-loop
    const held = await open({ os, settings, holdApp: true });
    check(`${name} (app held back)`, theme, held);
    assert.deepEqual(held.corner, PAGE[theme], `${name}: the first page is not the ${theme} page`);
    assert.equal(held.rootClass, `${theme}-theme`, `${name}: the root element's theme`);

    // eslint-disable-next-line no-await-in-loop
    const full = await open({ os, settings, holdApp: false });
    check(`${name} (app loaded)`, theme, full);
    assert.ok(
      full.rootClass.split(' ').includes(`${theme}-theme`) &&
        !full.rootClass.split(' ').includes(`${theme === 'light' ? 'dark' : 'light'}-theme`),
      `${name}: the app ends in "${full.rootClass}"`
    );
    console.log(`ok - ${name}: ${held.frames.length} + ${full.frames.length} frames ${theme}`);
  }

  // eslint-disable-next-line no-restricted-syntax
  for (const os of ['light', 'dark']) {
    // eslint-disable-next-line no-await-in-loop
    const bare = await open({ os, holdApp: true, stripBootstrap: true });
    check(`OS ${os}, no first-paint script`, os, bare);
    assert.deepEqual(bare.corner, PAGE[os], `OS ${os} without the script: the first page`);
    console.log(`ok - OS ${os}, no first-paint script: ${bare.frames.length} frames ${os}`);
  }
  console.log(`first-paint: all cases passed in ${browserName}`);
} finally {
  await browser.close();
  await stop();
}
