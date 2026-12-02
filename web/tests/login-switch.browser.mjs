// A login that switches to an account this device has signed in already,
// where the switch itself fails: the password form says why and is usable
// again, instead of staying behind its spinner. Needs no homeserver: the
// harness plays the backend.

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

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, switchRefused: true, formUsable: true }));
} finally {
  await browser.close();
}
