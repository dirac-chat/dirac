// Drives the registration and password reset pages against a real
// homeserver, through the backend. The test servers either take no new
// accounts or ask for a registration token; the suite never has the right
// token, so it makes no account. None of them sends email, so a password
// reset stops at the homeserver's refusal to send one. See the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
if (!homeserver) {
  console.log('skipped: DIRAC_TEST_HOMESERVER is not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const server = encodeURIComponent(homeserver);
const PATIENCE = { timeout: 60_000 };
const errors = [];

// What the homeserver says when asked to register with nothing.
const asked = await fetch(`${homeserver}/_matrix/client/v3/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: '{}',
});
const flows = asked.status === 401 ? (await asked.json()).flows.map((flow) => flow.stages) : [];
const tokenOnly = flows.some(
  (stages) => stages.includes('m.login.registration_token') && stages.length <= 2
);

/**
 * Waits for the question after `before` to be on screen, or for the
 * question to close (the form then says what went wrong). Returns the new
 * round, or undefined when the question closed.
 */
const nextRound = async (stage, before) => {
  const deadline = Date.now() + PATIENCE.timeout;
  for (;;) {
    if ((await stage.count()) === 0) return undefined;
    const round = Number(await stage.getAttribute('data-round'));
    const busy = await stage.getAttribute('data-busy');
    if (round > before && busy === 'false') return round;
    assert.ok(Date.now() < deadline, `no new question after round ${before}`);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
};

const run = async (page) => {
  await page.goto(`${base}/#/register/${server}/`);
  if (asked.status === 403) {
    await page.getByText('Registration has been disabled on this homeserver.').waitFor(PATIENCE);
    console.log('registration is closed here, and the page says so');
  } else {
    assert.equal(asked.status, 401, `the homeserver answered ${asked.status}`);
    assert.ok(tokenOnly, `flows this suite cannot drive: ${JSON.stringify(flows)}`);
    const username = `nobody${Date.now().toString(36)}`;
    await page.locator('input[name="usernameInput"]').fill(username, PATIENCE);
    await page.locator('input[name="passwordInput"]').fill('a password of the test');
    await page.locator('input[name="confirmPasswordInput"]').fill('a password of the test');
    await page.locator('input[name="tokenInput"]').fill('not-a-registration-token');
    await page.getByRole('button', { name: 'Register', exact: true }).click();

    // The homeserver refuses the token from the form, and the user is asked
    // for it again, with the homeserver's reason.
    const stage = page.getByTestId('register-stage');
    await stage.locator('input[name="retryTokenInput"]').waitFor(PATIENCE);
    await page.getByText(/^Step 1\/\d$/).waitFor();
    assert.ok((await stage.locator('b').count()) > 0, 'the reason is shown');
    // Another wrong one is refused the same way: the homeserver's answer is
    // a new question, not the one already on screen.
    const before = Number(await stage.getAttribute('data-round'));
    await stage.locator('input[name="retryTokenInput"]').fill('still-not-a-token');
    await stage.getByRole('button', { name: 'Continue' }).click();
    const round = await nextRound(stage, before);
    assert.ok(round !== undefined, 'the second token is asked for again, not given up');
    await stage.locator('input[name="retryTokenInput"]').waitFor(PATIENCE);
    assert.ok((await stage.locator('b').count()) > 0, 'the reason is shown again');

    // Giving up closes the question and leaves the form as it was.
    await page.getByRole('button', { name: 'Exit authentication' }).click();
    await stage.waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await page.locator('input[name="usernameInput"]').inputValue(), username);
    assert.match(page.url(), /#\/register\//);
    console.log('a wrong registration token is asked for again, and giving up keeps the form');
  }

  // A password reset: the homeserver sends no email here, and the page says
  // what it said.
  await page.goto(`${base}/#/reset-password/${server}/`);
  await page.locator('input[name="emailInput"]').fill('someone@example.org', PATIENCE);
  await page.locator('input[name="passwordInput"]').fill('a new password of the test');
  await page.locator('input[name="confirmPasswordInput"]').fill('a new password of the test');
  await page.getByRole('button', { name: 'Reset Password', exact: true }).click();
  await page.getByText(/M_[A-Z_]+: /).waitFor(PATIENCE);
  assert.equal(await page.getByTestId('reset-password-stage').count(), 0);
  console.log('a password reset the homeserver cannot mail is refused with its reason');
};

const context = await browser.newContext();
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
try {
  await run(page);
  assert.deepEqual(errors, [], 'no errors on the page');
  console.log('register suite passed');
} finally {
  await browser.close();
}
