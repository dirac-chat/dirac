// What a sign-out shows while it runs and once it stopped part way, and what
// a sign-in that could not start on this device says. Needs no homeserver:
// the harness plays the backend.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.SIGN_OUT_TEST_URL ?? 'http://127.0.0.1:8096';
const engines = { chromium, firefox, webkit };
const browserName = process.env.SIGN_OUT_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 10_000 };

try {
  const errors = [];
  const open = async (view) => {
    const page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/tests/sign-out.html?view=${view}`);
    return page;
  };
  // A step that times out says what the page showed.
  const shown = async (page, step) => {
    try {
      await step;
    } catch (error) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      throw new Error(`${error.message}\npage: ${text}\npage errors: ${JSON.stringify(errors)}`);
    }
  };

  // Under way: every view says so, with no way to start it again, and
  // shows nothing of the account.
  const running = await open('running');
  const screen = running.getByTestId('teardown-unfinished');
  await shown(
    running,
    screen.getByText('Signing out @someone:example.org…', { exact: true }).waitFor(PATIENCE)
  );
  assert.ok(await screen.getByRole('button', { name: 'Finish signing out' }).isDisabled());
  assert.equal(await running.getByText('The old chat.').count(), 0);
  assert.equal(await running.getByText(/Removing/).count(), 0);

  // Stopped part way: it says so, and finishing it signs out.
  const stopped = await open('stopped');
  const left = stopped.getByTestId('teardown-unfinished');
  await left
    .getByText("Couldn't finish signing out @someone:example.org: data is still on this device.", {
      exact: true,
    })
    .waitFor(PATIENCE);
  const finish = left.getByRole('button', { name: 'Finish signing out' });
  assert.ok(await finish.isEnabled());
  await finish.click();
  await stopped.waitForFunction(() =>
    window.mockBackend.calls().some((call) => call.method === 'accounts.remove')
  );
  const removal = (await stopped.evaluate(() => window.mockBackend.calls())).find(
    (call) => call.method === 'accounts.remove'
  );
  assert.deepEqual(removal.params, { account: 'pending:slot-1' }, 'that very slot');

  // A sign-in that could not start: the form says why, in the backend's
  // words, and keeps what was typed.
  const login = await open('login');
  await login.locator('input[name="usernameInput"]').fill('someone');
  await login.locator('input[name="passwordInput"]').fill('a password');
  await login.getByRole('button', { name: 'Login' }).click();
  await shown(
    login,
    login
      .getByText(
        'Failed to login. opening the account’s stores: the disk is full. Dirac could not yet delete what this sign-in stored on this device; finish signing out to delete it.',
        { exact: true }
      )
      .waitFor(PATIENCE)
  );
  assert.equal(await login.locator('input[name="usernameInput"]').inputValue(), 'someone');
  assert.equal(await login.locator('input[name="passwordInput"]').inputValue(), 'a password');

  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, running: true, stopped: true, login: true }));
} finally {
  await browser.close();
}
