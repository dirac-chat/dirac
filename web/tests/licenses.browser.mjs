// The page of licenses in every view: by itself, as a browser shows it in a
// tab, sent with the policies of the web client and of a Dirac server; in the
// apps' window, in a frame over the client, with its ways back; and opened as
// the window's own page. The list is the committed one with a few npm
// packages, as the build writes it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { effectiveHeaders } from '../deploymentHeaders.mjs';
import { buildList } from '../licenses/plugin.mjs';
import { hostPolicy, policy, policyText } from '../pagePolicy.mjs';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { answeredHosts } from './support/ownHosts.mjs';

const browser = await openHarnessBrowser(process.env.LICENSES_TEST_BROWSER ?? 'msedge');
const base = process.env.LICENSES_TEST_URL ?? 'http://127.0.0.1:8086';

const file = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const html = readFileSync(file('public/legal/licenses.html'), 'utf8');
const headers = readFileSync(file('public/_headers'), 'utf8');
const list = buildList(['react', 'jotai'].map((name) => file(`node_modules/${name}`)));
const total = list.packages.length;

/** What each host sends with the page. */
const served = Object.fromEntries(effectiveHeaders(headers, '/licenses.html'));
const POLICIES = {
  web: served,
  server: {
    ...served,
    'content-security-policy': [
      served['content-security-policy'],
      policyText(hostPolicy('server', 'app', undefined, base.replace('http', 'ws'))),
    ].join(', '),
  },
  window: { 'content-security-policy': policyText(policy('window', 'app')) },
};

const errors = [];
const PHONE = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
/** A page whose host serves the licenses; `app` makes it the apps' window. */
const open = async ({ host = 'web', app = false, phone = false, settings = undefined } = {}) => {
  const context = await browser.newContext(
    phone ? PHONE : { viewport: { width: 1200, height: 800 } }
  );
  const asked = { list: 0 };
  await context.route(`${base}/licenses.html`, (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', headers: POLICIES[host], body: html })
  );
  await context.route('**/legal/licenses.json', (route) => {
    asked.list += 1;
    if (asked.fail) return route.fulfill({ status: 503, body: '' });
    return route.fulfill({ json: list });
  });
  if (settings) {
    await context.addInitScript((value) => {
      window.localStorage.setItem('settings', JSON.stringify(value));
    }, settings);
  }
  if (app) {
    // Tauri puts its internals into the window's own page, not into a frame.
    await context.addInitScript(() => {
      if (window.parent !== window) return;
      const opened = [];
      Object.assign(window, {
        openedOutside: opened,
        __TAURI_INTERNALS__: {
          invoke: async (command, args) => {
            if (command === 'plugin:opener|open_url') opened.push(String(args.url));
            return null;
          },
          transformCallback: () => 0,
        },
      });
    });
  }
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) errors.push(message.text());
  });
  return { context, page, asked };
};
const openedOutside = (page) => page.evaluate(() => Reflect.get(window, 'openedOutside'));
const background = (page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
const LIGHT = 'rgb(247, 247, 247)';
const DARK = 'rgb(28, 28, 28)';

/** Clicks the address of jotai's source in `view`; its entry stays open once it was. */
const followSource = async (view) => {
  await view.getByRole('searchbox').fill('jotai');
  if (!(await view.locator('#list details[open]').count())) {
    await view.locator('#list summary').click();
  }
  await view.locator('#list .about a').click();
};

/** The list in `view`, a page or a frame, is there and does what it should. */
const listWorks = async (view, what) => {
  await view.getByRole('status').getByText(`${total} entries`).waitFor();
  assert.equal(await view.locator('#list > li').count(), total, `${what}: every entry`);
  const filter = view.getByRole('searchbox', { name: 'Filter by name or license' });
  await filter.fill('JOTAI');
  await view.getByRole('status').getByText(`1 of ${total}`).waitFor();
  const entry = view.locator('#list > li');
  assert.match(await entry.textContent(), /^jotai \d+\.\d+\.\d+MIT$/, `${what}: the entry`);
  await entry.locator('summary').click();
  await entry.locator('pre').getByText('Permission is hereby granted').waitFor();
  assert.match(await entry.textContent(), /In the client/, `${what}: where it is used`);
  await filter.fill('no such package');
  await view.getByRole('status').getByText(`0 of ${total}`).waitFor();
  await filter.fill('');
  await view.getByRole('status').getByText(`${total} entries`).waitFor();
};

try {
  for (const host of ['web', 'server']) {
    const { context, page } = await open({ host });
    await page.goto(`${base}/licenses.html`);
    await listWorks(page, host);
    await page.getByText('are not listed one by one').waitFor();
    assert.equal(await background(page), LIGHT, 'light, as the system');
    const back = page.getByRole('link', { name: 'Back to Dirac' });
    assert.equal(await back.getAttribute('href'), '/', 'the way back');
    // A link to a package's source opens in a tab of its own.
    answeredHosts.add('github.com');
    await context.route('https://github.com/**', (route) => route.fulfill({ body: 'source' }));
    const [tab] = await Promise.all([context.waitForEvent('page'), followSource(page)]);
    await tab.waitForURL('https://github.com/pmndrs/jotai');
    assert.equal(new URL(page.url()).pathname, '/licenses.html', 'the list stays');
    await context.close();
  }

  // A phone: nothing is wider than the screen, whatever a text holds.
  {
    const { context, page } = await open({
      phone: true,
      settings: { useSystemTheme: false, themeId: 'dark-theme' },
    });
    await page.goto(`${base}/licenses.html`);
    await listWorks(page, 'a phone');
    assert.equal(await background(page), DARK, "the client's own theme");
    for (const name of ['openssl-src', 'crossbeam-channel', 'aws-lc-sys', 'pdf']) {
      await page.getByRole('searchbox').fill(name);
      for (const summary of await page.locator('#list summary').all()) await summary.tap();
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 360, `${name} fits a phone (${width})`);
    }
    const small = await page
      .locator('#filter, #list summary')
      .evaluateAll((all) => all.filter((it) => it.getBoundingClientRect().height < 44).length);
    assert.equal(small, 0, 'large enough to tap');
    await context.close();
  }

  // The list that did not load can be asked for again.
  {
    const { context, page, asked } = await open();
    Object.assign(asked, { fail: true });
    await page.goto(`${base}/licenses.html`);
    await page.getByText("The list couldn't be loaded.").waitFor();
    Object.assign(asked, { fail: false });
    await page.getByRole('button', { name: 'Try Again' }).click();
    await listWorks(page, 'after a failure');
    await context.close();
  }

  // From the client in a browser: a new tab, and nothing asked for before.
  {
    const { context, page, asked } = await open();
    await page.goto(`${base}/tests/licenses.html`);
    await page.getByRole('button', { name: 'Open settings' }).click();
    const row = page.getByRole('button', { name: 'All licenses' });
    await row.waitFor();
    assert.equal(asked.list, 0, 'the list is not loaded before it is opened');
    const [tab] = await Promise.all([context.waitForEvent('page'), row.click()]);
    await listWorks(tab, 'a tab');
    assert.equal(new URL(tab.url()).pathname, '/licenses.html');
    const opener = await tab.evaluate(() => window.opener);
    assert.equal(opener, null, 'the tab has no hold on the client');
    assert.equal(await page.locator('iframe').count(), 0, 'no frame in a browser');
    await context.close();
  }

  // The apps' window, on a desktop and on a phone: over the client, which stays.
  for (const phone of [false, true]) {
    const what = phone ? 'the Android app' : 'the desktop app';
    const { context, page, asked } = await open({ host: 'window', app: true, phone });
    await page.goto(`${base}/tests/licenses.html?dark${phone ? '&phone' : ''}`);
    await page.getByRole('button', { name: 'Open settings' }).click();
    const row = page.getByRole('button', { name: 'All licenses' });
    await row.waitFor();
    assert.equal(asked.list, 0, `${what}: not loaded before it is opened`);
    const frames = page.locator('iframe');
    const frame = page.frameLocator('iframe');
    const show = async () => {
      await row.click();
      await frame.getByRole('status').getByText(`${total} entries`).waitFor();
    };
    const gone = async (how) => {
      await frames.waitFor({ state: 'detached' });
      // Settings are where they were, also once a history step has landed.
      await page.waitForTimeout(300);
      assert.equal(await page.getByTestId('settings').textContent(), 'open', `${what}: ${how}`);
    };

    await show();
    await listWorks(frame, what);
    const colors = page.frames()[1];
    assert.equal(await background(colors), DARK, `${what}: the theme of the client`);
    await page.evaluate(() => {
      document.documentElement.classList.replace('dark-theme', 'light-theme');
    });
    await colors.waitForFunction(() => document.documentElement.matches('.light-theme'));
    assert.equal(
      await frame.getByRole('link', { name: 'Back to Dirac' }).count(),
      0,
      `${what}: one way back, the client's`
    );
    const box = await frames.boundingBox();
    const size = page.viewportSize();
    const fills = box.width === size.width && box.height > size.height - 100;
    assert.ok(fills, `${what}: fills the window`);

    // A link goes to the system's browser through the client.
    await followSource(frame);
    await page.waitForFunction(() => Reflect.get(window, 'openedOutside').length > 0);
    assert.deepEqual(await openedOutside(page), ['https://github.com/pmndrs/jotai']);
    assert.equal(page.frames()[1].url(), `${base}/licenses.html`, `${what}: the list stays`);

    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await gone('closed by its button');
    await show();
    await frame.getByRole('searchbox').press('Escape');
    await gone('closed by Escape in the page');
    await show();
    await page.keyboard.press('Escape');
    await gone('closed by Escape');
    if (phone) {
      await show();
      await page.evaluate(() => window.history.back());
      await gone('closed by Back');
    }
    await context.close();
  }

  // As the page of the apps' window itself: a way back, and links outside.
  {
    const { context, page } = await open({ host: 'window', app: true });
    await page.goto(`${base}/licenses.html`);
    await followSource(page);
    assert.deepEqual(await openedOutside(page), ['https://github.com/pmndrs/jotai']);
    await context.route(`${base}/`, (route) => route.fulfill({ body: 'the client' }));
    await page.getByRole('link', { name: 'Back to Dirac' }).click();
    await page.waitForURL(`${base}/`);
    await context.close();
  }

  assert.deepEqual(errors, [], 'no errors, and nothing the policies refuse');
  console.log('licenses: the list, its filter and its ways back work in every view');
} finally {
  await browser.close();
}
