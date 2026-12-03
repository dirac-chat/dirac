// What Back does in the real app at phone size, against a real homeserver.
// Android's Back button goes back in the WebView's history while there is
// any and leaves the app at its first entry, so the history must hold no
// page that only sends the user on: once signed in, Back on the room list
// leaves the app, here as in a browser tab. Back from a room, from the
// settings and from a dialog keeps working as it does. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
  await friend.join(talk);
  await friend.send(talk, 'a message to open');

  const roomRow = page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true });
  const settingsShown = page.getByText('Logout', { exact: true });
  /**
   * Back, and the address it lands on. A surface takes its place in the
   * history a moment after it opens (`useSettingsBackNav`), sooner than
   * anyone presses Back.
   */
  const back = async () => {
    await page.waitForTimeout(500);
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForTimeout(1000);
    return page.url();
  };

  // The app is opened in a fresh tab: Back from its first page goes to the
  // blank page the tab started with, which is leaving the app.
  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);

  // Several sign-in pages, one after another, as a user who looked at the
  // registration first sees them: one opened by a link, one by an address
  // typed into the address bar, and one by a link again. Each is on the
  // screen before the next is opened, as it is for a person.
  const registerLink = page.getByRole('link', { name: 'Register', exact: true });
  await registerLink.click(PATIENCE);
  await page.waitForURL(/#\/register\//, PATIENCE);
  await registerLink.waitFor({ ...PATIENCE, state: 'detached' });
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/reset-password/${encodeURIComponent(homeserver)}/`);
  await page.getByText('Remember your password?', { exact: false }).waitFor(PATIENCE);
  await page.getByRole('link', { name: 'Login', exact: true }).first().click(PATIENCE);
  await page.waitForURL(/#\/login\//, PATIENCE);
  // Another homeserver picked from the list, and back: at phone size the
  // list is a drawer with an entry of its own in the history, which the
  // page of the homeserver picked used to leave behind it.
  const pick = async (server) => {
    await page.locator('button[aria-pressed]').first().click(PATIENCE);
    await page.locator(`[data-server="${server}"]`).click(PATIENCE);
    await page.waitForFunction(
      (path) => window.location.hash.startsWith(path),
      `#/login/${encodeURIComponent(server)}`,
      PATIENCE
    );
    await page
      .locator('[data-server]')
      .first()
      .waitFor({ ...PATIENCE, state: 'detached' });
    await page.waitForTimeout(500);
  };
  await pick('example.test');
  await pick(homeserver);
  // The form is drawn again once the page has looked the homeserver up:
  // what is typed before that is lost.
  await page.waitForFunction(
    () =>
      !!document.querySelector('input[name="usernameInput"]') &&
      !document.body.innerText.includes('Looking for homeserver'),
    null,
    PATIENCE
  );
  await page.waitForTimeout(1000);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  assert.equal(await page.locator('input[name="usernameInput"]').inputValue(), accounts[0].user);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await roomRow.waitFor(PATIENCE);
  await page.waitForTimeout(1500);
  assert.match(page.url(), /#\/home\/$/);

  // Back on the room list leaves the app: none of the sign-in pages is
  // left behind it.
  assert.equal(await back(), 'about:blank', 'Back after signing in stayed in the app');
  // Forward comes back to the room list, still signed in.
  await page.goForward();
  await roomRow.waitFor(PATIENCE);
  assert.match(page.url(), /#\/home\/$/);

  // Back from a room returns to the room list.
  await roomRow.click();
  await page.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  assert.match(await back(), /#\/home\/$/);
  await roomRow.waitFor(PATIENCE);
  assert.equal(await page.getByTestId('timeline').count(), 0);

  // Back closes the settings.
  await page.getByTestId('account-tab').click(PATIENCE);
  await settingsShown.waitFor(PATIENCE);
  assert.match(await back(), /#\/home\/$/);
  await settingsShown.waitFor({ ...PATIENCE, state: 'hidden' });

  // Back closes a dialog.
  await page.getByText('Join with Address', { exact: true }).click(PATIENCE);
  const prompt = page.getByText('Enter public address to join the community', { exact: false });
  await prompt.waitFor(PATIENCE);
  assert.match(await back(), /#\/home\/$/);
  await prompt.waitFor({ ...PATIENCE, state: 'hidden' });
  await roomRow.waitFor(PATIENCE);

  // And Back on the room list leaves the app again.
  assert.equal(await back(), 'about:blank', 'Back on the room list stayed in the app');

  // Opened again while signed in, the app shows the room list, and Back
  // leaves it at once.
  await page.goto(`${base}/`);
  await roomRow.waitFor(PATIENCE);
  await page.waitForTimeout(1500);
  assert.equal(await back(), 'about:blank', 'Back after opening the app stayed in it');

  // At desktop size a space's own page leads on to its lobby. Opened from a
  // room, the lobby comes after the room in the history: Back returns to
  // the room, whose entry the redirect used to erase.
  const crew = await me.createRoom({ name: 'Crew', creation_content: { type: 'm.space' } });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/`);
  await roomRow.click(PATIENCE);
  await page.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  const inRoom = page.url();
  await page.locator(`button[data-id="${crew}"]`).click(PATIENCE);
  await page.waitForURL(/\/lobby\/?$/, PATIENCE);
  assert.equal(await back(), inRoom, 'opening a space erased the room before it');

  // Signing out leaves none of the account's pages behind the login page:
  // Back from it leaves the app, in a tab of its own here, instead of going
  // through the pages the account had open, each sending on to the login
  // page again.
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width: 1280, height: 900 });
  await tab.goto(`${base}/#/home/`);
  await tab.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click(PATIENCE);
  await tab.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  await tab.getByTestId('account-tab').click(PATIENCE);
  await tab.getByRole('button', { name: 'Logout' }).click(PATIENCE);
  await tab.getByRole('button', { name: 'Logout' }).last().click(PATIENCE);
  await tab.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await tab.waitForTimeout(500);
  await tab.goBack({ waitUntil: 'commit' });
  await tab.waitForTimeout(1000);
  assert.equal(tab.url(), 'about:blank', 'Back after signing out stayed in the app');

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({
    viewport: { width: 412, height: 915 },
    isMobile: browserName !== 'firefox',
    hasTouch: true,
  });
  // The test homeserver is the app's default one, and the other is a name
  // that cannot exist, so that no step of the suite looks up a public
  // homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver, 'example.test'],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  // Every change of the history, for when a step fails.
  await context.addInitScript(() => {
    const log = [];
    /** @type {any} */ (window).__historyLog = log;
    const note = (what) =>
      log.push(
        `${Math.round(performance.now())} ${what} ${window.location.hash} ${JSON.stringify(
          window.history.state
        )}`
      );
    ['pushState', 'replaceState', 'go'].forEach((name) => {
      const original = History.prototype[name];
      History.prototype[name] = function patched(...args) {
        note(
          `${name}(${name === 'go' ? args[0] : JSON.stringify(args[0])}${
            name === 'go' ? '' : `, ${args[2]}`
          }) from`
        );
        const result = original.apply(this, args);
        note(`  after ${name}:`);
        return result;
      };
    });
    window.addEventListener('popstate', () => note('popstate'));
    window.addEventListener('hashchange', () => note('hashchange'));
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    const history = await page
      .evaluate(() => /** @type {any} */ (window).__historyLog ?? [])
      .catch(() => []);
    console.error(['HISTORY', ...history].join('\n'));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, backButton: true }));
  await context.close();
} finally {
  await browser.close();
}
