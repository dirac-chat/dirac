// Drives the real app against a real homeserver: the parts that have moved to
// the backend. Like the `backend` suite it needs a homeserver and accounts;
// see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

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

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const fillLogin = async (page, user, password) => {
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

const errors = [];
const consoleLines = [];

const run = async (context, page) => {
  // With no account, the app opens on the login page of the default
  // homeserver, which the backend looks up.
  await page.goto(`${base}/`);
  await page.waitForURL((url) => `${url.href}/`.startsWith(loginUrl));
  await page.locator('input[name="usernameInput"]').waitFor();

  // A wrong password is reported, and the form stays usable.
  await fillLogin(page, accounts[0].user, 'not the password');
  await page.getByText('Invalid Username or Password.').waitFor();

  // The right one opens the client.
  await fillLogin(page, accounts[0].user, accounts[0].password);
  const signedIn = page.getByTestId('signed-in-as');
  await signedIn.waitFor(PATIENCE);
  assert.match(await signedIn.textContent(), new RegExp(`@${accounts[0].user}:`));
  assert.match(page.url(), /#\/home\//);

  // A reload restores the session without a login.
  await page.reload();
  await signedIn.waitFor(PATIENCE);

  // The login page sends a logged-in user back to the client.
  await page.goto(loginUrl);
  await page.waitForURL(/#\/home\//);

  // A second tab is logged in as well.
  const second = await context.newPage();
  await second.goto(`${base}/`);
  await second.getByTestId('signed-in-as').waitFor(PATIENCE);
  await second.close();

  // Logging out returns to the login page, and the session is gone for good.
  await page.getByRole('button', { name: 'Logout', exact: true }).click();
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.waitForURL(/#\/login\//);

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...consoleLines.slice(-30)].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, login: true, restore: true, logout: true }));
  await context.close();
} finally {
  await browser.close();
}
