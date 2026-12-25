// A login that switches to an account this device has signed in already,
// where the switch itself fails: the password form says why and is usable
// again, instead of staying behind its spinner. And a homeserver that limits
// being looked up: the page says so at once and looks it up again on Try
// Again. And a homeserver address changed with the form filled in: the
// password goes only to the server the field shows, never to the one before,
// and what was typed stays in the form for the new server. Needs no homeserver: the harness plays the backend.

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
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByText('could not switch to it').waitFor({ timeout: 10_000 });
  assert.deepEqual(await page.evaluate(() => window.loginHarness.sent), [
    'auth.loginPassword',
    'accounts.setActive',
  ]);
  // The form is given back: nothing covers it, and retrying works.
  await page
    .getByRole('button', { name: 'Sign In', exact: true })
    .click({ trial: true, timeout: 5_000 });
  await page.locator('input[name="passwordInput"]').fill('another try', { timeout: 5_000 });
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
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
  await slow.getByText('Incorrect username or password.').waitFor({ timeout: 10_000 });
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
  await refresh.getByText('Couldn’t connect to the homeserver.', { exact: false }).waitFor();
  assert.equal(await password.inputValue(), 'keep this password');
  // The form stays usable for typing, but nothing can be sent.
  assert.equal(
    await refresh.getByRole('button', { name: 'Sign In', exact: true }).isDisabled(),
    true
  );
  await password.fill('keep this password', { timeout: 5_000 });
  await again.click();
  await refresh.getByRole('button', { name: 'Sign In', exact: true }).click({ trial: true });
  assert.equal(await password.inputValue(), 'keep this password');

  // Two homeservers: with the form filled in on the first, the field is
  // changed to the second and Login pressed at once, before the second is
  // looked up and while it is. The first is never sent the password, and
  // what was typed stays.
  const pick = await browser.newPage();
  pick.on('pageerror', (error) => errors.push(error.message));
  await pick.goto(`${base}/tests/login-switch.html?view=picker`);
  const pickUser = pick.locator('input[name="usernameInput"]');
  const pickPassword = pick.locator('input[name="passwordInput"]');
  const pickServer = pick.locator('#auth-server');
  const pickLogin = pick.getByRole('button', { name: 'Sign In', exact: true });
  const logins = (target) =>
    target.evaluate(() =>
      window.loginHarness.calls.filter((call) => call.method === 'auth.loginPassword')
    );
  const lookups = () =>
    pick.evaluate(() =>
      window.loginHarness.calls
        .filter((call) => call.method === 'auth.discover')
        .map((call) => call.server)
    );
  const loginEnabled = (target) =>
    target.waitForFunction(
      () => document.querySelector('button[type="submit"]')?.hasAttribute('disabled') === false,
      { timeout: 5_000 }
    );
  const submitAnyway = () =>
    pick.evaluate(() => {
      document.querySelector('button[type="submit"]')?.click();
      document
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  await pickUser.waitFor({ timeout: 10_000 });
  await pickUser.fill('someone');
  await pickPassword.fill('a password');
  await pickServer.fill('two.example');
  // Meanwhile the fields stay usable: Tab from the homeserver field reaches
  // Username, and what is typed there lands and is kept.
  const activeName = () => pick.evaluate(() => document.activeElement?.getAttribute('name'));
  // From the field, past its list button, to Username.
  await pick.keyboard.press('Tab');
  await pick.keyboard.press('Tab');
  assert.equal(await activeName(), 'usernameInput', 'Tab reaches Username');
  await pick.keyboard.press('End');
  await pick.keyboard.type('-2');
  assert.equal(await pickUser.inputValue(), 'someone-2');
  // Pressed at once, and Enter in the field: the field shows the second,
  // the first is still the one looked up.
  await pick.keyboard.press('Enter');
  await submitAnyway();
  await pick.waitForTimeout(200);
  assert.deepEqual(await logins(pick), [], 'the first server is never sent the password');
  assert.equal(await pickLogin.isDisabled(), true, 'Login waits for the shown server');
  // The second is looked up after the wait, and held: still no login.
  await pick.waitForFunction(
    () => window.loginHarness.calls.some((call) => call.server === 'two.example'),
    { timeout: 5_000 }
  );
  await submitAnyway();
  assert.equal(await pickLogin.isDisabled(), true, 'Login waits for the lookup');
  assert.deepEqual(await logins(pick), []);
  assert.equal(await pickUser.inputValue(), 'someone-2');
  assert.equal(await pickPassword.inputValue(), 'a password');
  await pickUser.focus();
  await pick.keyboard.press('End');
  // Once it is found, the page is the second's, with what was typed: in no
  // frame are the fields empty, and typing goes on in the same field.
  await pick.evaluate(() => {
    /** @type {{ seen: string[]; stop: boolean }} */
    const watch = { seen: [], stop: false };
    Object.assign(window, { fieldWatch: watch });
    const look = () => {
      const user = document.querySelector('input[name="usernameInput"]');
      const pass = document.querySelector('input[name="passwordInput"]');
      const value = (/** @type {Element | null} */ field) =>
        field instanceof HTMLInputElement ? field.value : '(none)';
      watch.seen.push(`${value(user)}|${value(pass)}`);
      if (!watch.stop) requestAnimationFrame(look);
    };
    look();
  });
  await pick.evaluate(() => window.loginHarness.releaseLookup());
  await loginEnabled(pick);
  await pick.waitForTimeout(300);
  const seen = await pick.evaluate(() => {
    const watch = /** @type {{ seen: string[]; stop: boolean }} */ (
      Reflect.get(window, 'fieldWatch')
    );
    watch.stop = true;
    return watch.seen;
  });
  assert.deepEqual([...new Set(seen)], ['someone-2|a password'], 'the fields never empty');
  await pick.keyboard.type('!');
  assert.equal(await activeName(), 'usernameInput', 'the focus stays in Username');
  assert.equal(await pickUser.inputValue(), 'someone-2!');
  assert.equal(await pickPassword.inputValue(), 'a password');
  assert.deepEqual(await logins(pick), [], 'nothing is sent without Login');

  // A field emptied signs in nowhere, and an address typed and then
  // overruled by a pick from the list is never looked up.
  await pickServer.fill('');
  await pick.waitForTimeout(1_200);
  await submitAnyway();
  assert.equal(await pickLogin.isDisabled(), true, 'an empty field signs in nowhere');
  assert.deepEqual(await lookups(), ['one.example', 'two.example']);
  // In the page, so that the pick comes within the second after the typing
  // that starts a lookup, however busy the machine is.
  await pickServer.focus();
  await pick.evaluate(async () => {
    document.execCommand('insertText', false, 'three.example');
    /** @type {HTMLElement | null} */ (
      document.querySelector('button[aria-label="Choose homeserver"]')
    )?.click();
    /** @returns {HTMLElement | null} */
    const entry = () => document.querySelector('button[data-server="one.example"]');
    while (!entry()) await new Promise(requestAnimationFrame);
    entry()?.click();
  });
  await loginEnabled(pick);
  await pick.waitForTimeout(1_200);
  assert.deepEqual(await lookups(), ['one.example', 'two.example', 'one.example']);
  assert.equal(await pickServer.inputValue(), 'one.example');
  assert.deepEqual(await logins(pick), []);
  assert.equal(await pickUser.inputValue(), 'someone-2!');
  assert.equal(await pickPassword.inputValue(), 'a password');
  await pickLogin.click();
  await pick.waitForFunction(
    () => window.loginHarness.calls.some((call) => call.method === 'auth.loginPassword'),
    { timeout: 5_000 }
  );
  assert.deepEqual(await logins(pick), [{ method: 'auth.loginPassword', server: 'one.example' }]);

  // Changed to the second and pressed once it is looked up: it goes there.
  const second = await browser.newPage();
  second.on('pageerror', (error) => errors.push(error.message));
  await second.goto(`${base}/tests/login-switch.html?view=picker`);
  await second.locator('input[name="usernameInput"]').fill('someone');
  await second.locator('input[name="passwordInput"]').fill('a password');
  await second.locator('#auth-server').fill('two.example');
  await second.waitForFunction(
    () => window.loginHarness.calls.some((call) => call.server === 'two.example'),
    { timeout: 5_000 }
  );
  await second.evaluate(() => window.loginHarness.releaseLookup());
  await loginEnabled(second);
  assert.equal(await second.locator('input[name="usernameInput"]').inputValue(), 'someone');
  assert.equal(await second.locator('input[name="passwordInput"]').inputValue(), 'a password');
  await second.getByRole('button', { name: 'Sign In', exact: true }).click();
  await second.waitForFunction(
    () => window.loginHarness.calls.some((call) => call.method === 'auth.loginPassword'),
    { timeout: 5_000 }
  );
  assert.deepEqual(await logins(second), [{ method: 'auth.loginPassword', server: 'two.example' }]);

  // A server with single sign-on only: the kept password is shown nowhere
  // and sent nowhere, and comes back with the first server.
  const sso = await browser.newPage();
  sso.on('pageerror', (error) => errors.push(error.message));
  await sso.goto(`${base}/tests/login-switch.html?view=picker`);
  await sso.locator('input[name="usernameInput"]').fill('someone');
  await sso.locator('input[name="passwordInput"]').fill('a password');
  await sso.locator('#auth-server').fill('sso.example');
  await sso.locator('#auth-server').press('Enter');
  await sso.getByText('Single sign-on only.').waitFor({ timeout: 5_000 });
  assert.equal(await sso.locator('input[name="passwordInput"]').count(), 0);
  assert.equal(
    await sso.evaluate(() =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === 'a password')
    ),
    false,
    'the kept password is in no field'
  );
  await sso.locator('#auth-server').fill('one.example');
  await sso.locator('#auth-server').press('Enter');
  await loginEnabled(sso);
  assert.equal(await sso.locator('input[name="usernameInput"]').inputValue(), 'someone');
  assert.equal(await sso.locator('input[name="passwordInput"]').inputValue(), 'a password');
  assert.deepEqual(await logins(sso), []);

  assert.deepEqual(errors, []);
  process.stdout.write(
    `${JSON.stringify({
      browser: browserName,
      switchRefused: true,
      formUsable: true,
      singleSubmit: true,
      limitedLookup: true,
      refreshKeepsPassword: true,
      passwordOnlyToShownServer: true,
      fieldsKeptAcrossServers: true,
    })}\n`
  );
} finally {
  await browser.close();
}
