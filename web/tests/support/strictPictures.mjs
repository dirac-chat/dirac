// What the suites about "Never, even for profiles" share: the app on the mock
// world with a picture in every place, and every picture it asks for.

import { App } from './screenShots.mjs';
import { HOMESERVER, pictureOf } from './mockPictures.mjs';

/** What the setting is kept as: "never" for older versions, and what it holds back besides. */
export const STRICT = { mediaAutoLoad: 'never', mediaAutoLoadProfiles: false };

/** The name a picture of the mock world has, without its size: `avatar-heron`. */
const nameOf = (mediaId) => decodeURIComponent(mediaId).replace(/-\d+x\d+$/, '');

/** Opens the app at `path` in a browser context of its own. */
export const openWorld = async (
  browser,
  base,
  { path, settings = STRICT, vary = ['pictures'], width = 1440 }
) => {
  const context = await browser.newContext({
    viewport: { width, height: width > 750 ? 900 : 844 },
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errors = [];
  /** The names of the pictures asked for, in turn. */
  const asked = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await context.route(
    (url) => url.protocol === 'https:',
    (route) => {
      const url = new URL(route.request().url());
      const media = url.pathname.match(/\/media\/(?:v3\/)?(?:thumbnail|download)\/[^/]+\/([^/]+)/);
      const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
      };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 200, headers });
      // Anything else that looks like a picture counts too, wherever it is from.
      if (media) asked.push(nameOf(media[1]));
      else if (route.request().resourceType() === 'image') asked.push(url.href);
      if (url.origin !== HOMESERVER || !media) return route.fulfill({ status: 404, headers });
      return route.fulfill({
        status: 200,
        headers,
        contentType: 'image/png',
        body: pictureOf(decodeURIComponent(media[1])),
      });
    }
  );
  const query = new URLSearchParams({ with: vary.join(','), settings: JSON.stringify(settings) });
  await page.goto(`${base}/tests/app-screens.html?${query}#${path}`);
  // A busy machine takes its time, and only the pictures matter here.
  const app = new App(page, 20_000);
  const comeToRest = app.still.bind(app);
  app.still = (options) =>
    comeToRest(options).catch(async (error) => {
      // A spinner never does, and WebKit does not tell of every database
      // transaction that ended: then what it asks for has a second to come.
      if (!/never came to rest/.test(error.message)) throw error;
      await page.waitForTimeout(1000);
    });
  await app.still();
  return {
    app,
    page,
    asked,
    errors,
    /** The pictures asked for since this was last called, each once. */
    news: () => [...new Set(asked.splice(0))].sort(),
    /** Chooses in another tab, so that this one stays as it is. */
    choose: async (chosen) => {
      await page.evaluate((next) => {
        const { mediaAutoLoadProfiles, ...rest } = JSON.parse(localStorage.getItem('settings'));
        localStorage.setItem('settings', JSON.stringify({ ...rest, ...next }));
        window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
      }, chosen);
      await app.still();
    },
    close: () => context.close(),
  };
};

/** Runs `work` on each of `all`, a few at a time. */
export const several = async (all, work, places = 3) => {
  const waiting = [...all];
  await Promise.all(
    Array.from({ length: places }, async () => {
      while (waiting.length > 0) {
        // eslint-disable-next-line no-await-in-loop
        await work(waiting.shift());
      }
    })
  );
};
