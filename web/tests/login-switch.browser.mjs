// A login that switches to an account this device has signed in already,
// where the switch itself fails: the password form says why and is usable
// again, instead of staying behind its spinner. And a homeserver that limits
// being looked up: the page says so at once and looks it up again on Try
// Again. Needs no homeserver: the harness plays the backend.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.LOGIN_TEST_URL ?? 'http://127.0.0.1:8096';
const engines = { chromium, firefox, webkit };
const browserName = process.env.LOGIN_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

try {
  const errors = [];
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/login-switch.html`);
  await page.waitForFunction(() => window.loginHarness !== undefined);
  // A form that does not render says why.
  await page
    .locator('input[name="usernameInput"]')
    .waitFor({ timeout: 10_000 })
    .catch((error) => {
      throw new Error(`${error.message}\npage errors: ${JSON.stringify(errors)}`);
    });

  await page.locator('input[name="usernameInput"]').fill('someone');
  await page.locator('input[name="passwordInput"]').fill('a password');
  await page.getByRole('button', { name: 'Login' }).click();
  await page.getByText('could not switch to it').waitFor({ timeout: 10_000 });
  assert.deepEqual(await page.evaluate(() => window.loginHarness.sent), [
    'auth.loginPassword',
    'accounts.setActive',
  ]);
  // The form is given back: nothing covers it.
  await page.getByRole('button', { name: 'Login' }).click({ trial: true, timeout: 5_000 });
  await page.locator('input[name="passwordInput"]').fill('another try', { timeout: 5_000 });

  const lookup = await browser.newPage();
  lookup.on('pageerror', (error) => errors.push(error.message));
  await lookup.goto(`${base}/tests/login-switch.html?view=lookup`);
  await lookup
    .getByText('The homeserver is limiting requests right now.')
    .waitFor({ timeout: 10_000 });
  await lookup.getByRole('button', { name: 'Try Again' }).click();
  await lookup.getByText('The homeserver was found.').waitFor({ timeout: 10_000 });
  assert.deepEqual(await lookup.evaluate(() => window.loginHarness.sent), [
    'accounts.beginLogin',
    'auth.discover',
    'auth.discover',
  ]);

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      switchRefused: true,
      formUsable: true,
      limitedLookup: true,
    })
  );
} finally {
  await browser.close();
}
