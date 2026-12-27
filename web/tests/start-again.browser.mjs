// A page whose first scripts did not load comes up all the same: it loads
// itself again, a few times and with pauses. Runs a build (`npm run build`
// first) behind the headers its host sends, so the script in index.html that
// does this runs under the deployed script policy. Needs no homeserver.

import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveDist } from './support/dist-server.mjs';

const port = Number(process.env.START_AGAIN_PORT ?? 8095);
const dist = fileURLToPath(new URL('../dist', import.meta.url));
const app = `http://127.0.0.1:${port}`;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const [, entry] = readFileSync(`${dist}/index.html`, 'utf8').match(
  /<script type="module"[^>]* src="\.?(\/static\/[^"]+)"/
);
/** The app's own module, which the first one loads when it runs. */
const [appModule] = [
  ...readFileSync(`${dist}${entry}`, 'utf8').matchAll(/import\("\.(\/[^"]+)"\)/g),
]
  .map(([, file]) => `/static${file}`)
  .filter((file) => !file.includes('questionWindow'));
assert.ok(appModule, "the app's module was not found");

/** What the module's host does with it, as many times as a case says. */
const LOSSES = {
  'the network goes': (route) => route.abort('internetdisconnected'),
  'the deployment does not have it yet': (route) =>
    route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }),
  'the page comes in its place': (route) =>
    route.fulfill({ contentType: 'text/html', body: readFileSync(`${dist}/index.html`, 'utf8') }),
};
const CASES = [
  ...Object.keys(LOSSES).map((loss) => ({ module: 'first', loss, times: 1 })),
  // Pauses of 0, 1 and 3 s.
  { module: 'first', loss: 'the network goes', times: 3 },
  { module: 'second', loss: 'the network goes', times: 1 },
  { module: 'second', loss: 'the deployment does not have it yet', times: 1 },
];

const stop = await serveDist(dist, port);
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const run = async ({ module, loss, times }, path) => {
  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: ['suite.example'],
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  let left = times;
  await context.route(`${app}${path}`, (route) => {
    if (left === 0) return route.continue();
    left -= 1;
    return LOSSES[loss](route);
  });
  const page = await context.newPage();
  const refused = [];
  page.on('console', (message) => {
    if (/Content.Security.Policy/i.test(message.text())) refused.push(message.text());
  });
  let loads = 0;
  page.on('domcontentloaded', () => {
    loads += 1;
  });
  await page.goto(`${app}/`, { waitUntil: 'commit' });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount, null, {
    timeout: 30_000,
  });
  assert.equal(left, 0, `${module}: ${loss}: the module was not lost`);
  assert.deepEqual(refused, []);
  // The count is gone, and nothing loads the page again.
  await page.waitForFunction(() => sessionStorage.getItem('dirac_boot_reloaded') === null);
  const before = loads;
  await page.waitForTimeout(1_500);
  assert.equal(loads, before, `${module}: ${loss}: the page loaded again after the app came`);
  await context.close();
  console.log(`ok - the ${module} module, ${loss}, ${times}x: the app is there`);
};

/** The user goes elsewhere while the page loads, or waits to load again: it lets them. */
const leave = async ({ module, waits }, path) => {
  const context = await browser.newContext();
  // Lost at once each time, or never answered.
  await context.route(`${app}${path}`, (route) => (waits ? route.abort() : undefined));
  await context.route(`${app}/elsewhere`, async (route) => {
    await new Promise((resolve) => {
      setTimeout(resolve, waits ? 4_000 : 1_000);
    });
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html>elsewhere' });
  });
  const page = await context.newPage();
  await page.goto(`${app}/`, { waitUntil: 'commit' });
  // Loads at 0 and 1 s, then a pause of 3 s to leave in.
  await page.waitForTimeout(waits ? 2_000 : 700);
  await page.evaluate(() => {
    window.location.href = '/elsewhere';
  });
  await page.waitForTimeout(waits ? 5_500 : 2_500);
  assert.equal(new URL(page.url()).pathname, '/elsewhere', `${module} module: pulled back`);
  await context.close();
  console.log(`ok - leaving while ${waits ? 'it waits for' : 'it loads'} the ${module} module`);
};

try {
  const paths = { first: entry, second: appModule };
  // eslint-disable-next-line no-restricted-syntax
  for (const one of CASES) {
    // eslint-disable-next-line no-await-in-loop
    await run(one, paths[one.module]);
  }
  await Promise.all(
    [
      { module: 'first', waits: false },
      { module: 'second', waits: false },
      { module: 'first', waits: true },
    ].map((one) => leave(one, paths[one.module]))
  );
  console.log(`start-again: all cases passed in ${browserName}`);
} finally {
  await browser.close();
  await stop();
}
