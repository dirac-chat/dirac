// A login that switches to an account this device has signed in already,
// where the switch itself fails: the password form says why and is usable
// again, instead of staying behind its spinner. And a homeserver that limits
// being looked up: the page says so at once and looks it up again on Try
// Again. Needs no homeserver: the harness plays the backend.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.LOGIN_TEST_URL ?? 'http://127.0.0.1:8096';
const browserName = process.env.LOGIN_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);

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
  // The form is given back: nothing covers it, and retrying works.
  await page.getByRole('button', { name: 'Login' }).click({ trial: true, timeout: 5_000 });
  await page.locator('input[name="passwordInput"]').fill('another try', { timeout: 5_000 });
  await page.getByRole('button', { name: 'Login' }).click();
  await page.waitForFunction(() => window.loginHarness.sent.length === 4, { timeout: 10_000 });
  assert.deepEqual(await page.evaluate(() => window.loginHarness.sent), [
    'auth.loginPassword',
    'accounts.setActive',
    'auth.loginPassword',
    'accounts.setActive',
  ]);

  const slow = await browser.newPage();
  slow.on('pageerror', (error) => errors.push(error.message));
  await slow.goto(`${base}/tests/login-switch.html?view=slow`);
  await slow.waitForFunction(() => window.loginHarness !== undefined);
  await slow.locator('input[name="usernameInput"]').fill('someone');
  await slow.locator('input[name="passwordInput"]').fill('a password');
  // Rapid double-submit on the same tick plus Enter while loading only sends one login.
  await slow.evaluate(() => {
    const form = document.querySelector('form');
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await slow.waitForFunction(
    () => document.querySelector('button[type="submit"]')?.hasAttribute('disabled') === true,
    { timeout: 5_000 }
  );
  assert.equal(
    await slow.evaluate(() => document.activeElement?.getAttribute('name') ?? null),
    null,
    'submit blurs the focused field'
  );
  await slow.keyboard.press('Enter');
  await slow.evaluate(() => {
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(await slow.evaluate(() => window.loginHarness.sent), ['auth.loginPassword']);

  // After a failed login the form unlocks and can submit again.
  await slow.evaluate(() => window.loginHarness.rejectLogin());
  await slow.getByText('Invalid Username or Password.').waitFor({ timeout: 10_000 });
  await slow.waitForFunction(
    () => document.querySelector('button[type="submit"]')?.hasAttribute('disabled') === false,
    { timeout: 5_000 }
  );
  await slow.locator('input[name="passwordInput"]').focus();
  await slow.keyboard.press('Enter');
  await slow.waitForFunction(() => window.loginHarness.sent.length === 2, { timeout: 5_000 });

  // While waiting for the signed-in account to become ready, extra submits are ignored.
  await slow.evaluate(() => window.loginHarness.resolveLogin());
  await slow.evaluate(() => {
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(await slow.evaluate(() => window.loginHarness.sent), [
    'auth.loginPassword',
    'auth.loginPassword',
  ]);
  await slow.evaluate(() => window.loginHarness.markAccountReady());
  await slow.getByText('Opened home.').waitFor({ timeout: 10_000 });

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

  const refresh = await browser.newPage();
  refresh.on('pageerror', (error) => errors.push(error.message));
  await refresh.goto(`${base}/tests/login-switch.html?view=refresh`);
  const password = refresh.locator('input[name="passwordInput"]');
  await password.fill('keep this password');
  const again = refresh.getByRole('button', { name: 'Look up again' });
  await again.click();
  await refresh.getByText('Failed to connect.', { exact: false }).waitFor();
  assert.equal(await password.inputValue(), 'keep this password');
  assert.equal(await password.evaluate((field) => !!field.closest('[inert]')), true);
  await again.click();
  await refresh.getByRole('button', { name: 'Login' }).click({ trial: true });
  assert.equal(await password.inputValue(), 'keep this password');

  assert.deepEqual(errors, []);
  process.stdout.write(
    `${JSON.stringify({
      browser: browserName,
      switchRefused: true,
      formUsable: true,
      singleSubmit: true,
      limitedLookup: true,
      refreshKeepsPassword: true,
    })}\n`
  );
} finally {
  await browser.close();
}
