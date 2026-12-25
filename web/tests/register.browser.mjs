// Drives the registration and password reset pages against a real
// homeserver, through the backend. The test servers either take no new
// accounts or ask for a registration token; the suite never has the right
// token, so it makes no account. None of them sends email, so a password
// reset stops at the homeserver's refusal to send one. See the README.

import './support/ownHosts.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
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
  // so in words, never as the homeserver's code.
  await page.goto(`${base}/#/reset-password/${server}/`);
  await page.locator('input[name="emailInput"]').fill('someone@example.org', PATIENCE);
  await page.locator('input[name="passwordInput"]').fill('a new password of the test');
  await page.locator('input[name="confirmPasswordInput"]').fill('a new password of the test');
  await page.getByRole('button', { name: 'Reset Password', exact: true }).click();
  await page
    .getByRole('alert')
    .getByText(
      /^(Your password hasn’t changed\.|You can’t reset this account’s password|No account on this homeserver|This homeserver doesn’t allow this email address)/
    )
    .waitFor(PATIENCE);
  assert.equal(await page.getByText(/\bM_[A-Z_]+/).count(), 0);
  assert.equal(await page.getByTestId('reset-password-stage').count(), 0);
  console.log('a password reset the homeserver cannot mail is refused with its reason');
};

// The rig's live servers do not offer a terms stage. Supply the registration
// answers here while the real client and backend drive the form and challenge.
const checkTerms = async () => {
  const stage = 'm.login.terms';
  const unreadable = { en: { url: 'ftp://example.org/policy' } };
  const missing = /did not provide a valid link for every required policy/;
  const readable = {
    privacy: {
      en: { name: 'Unusable English link', url: 'ftp://example.org/privacy' },
      de: { name: 'Datenschutz', url: 'https://example.org/privacy-de' },
    },
    rules: {
      en: { name: 'Rules', url: 'https://example.org/rules-en' },
      fr: { name: 'Règles', url: 'https://example.org/rules-fr' },
    },
  };
  const incomplete = { ...readable, required: unreadable };
  const scenarios = [
    { initial: incomplete, challenge: incomplete, consent: 'unavailable' },
    { initial: readable, challenge: incomplete, consent: 'unavailable' },
    {
      initial: readable,
      challenge: { ...readable, rules: { ...readable.rules, version: '2' } },
      consent: 'again',
    },
    { initial: readable, challenge: readable, consent: 'same' },
  ];
  for (const { initial, challenge, consent } of scenarios) {
    let answers = 0;
    const homeserverFixture = createServer(async (request, response) => {
      const path = request.url?.split('?')[0];
      response.setHeader('Access-Control-Allow-Origin', new URL(base).origin);
      response.setHeader('Access-Control-Allow-Headers', 'content-type');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'OPTIONS') {
        response.writeHead(204).end();
        return;
      }
      const reply = (status, data) => response.writeHead(status).end(JSON.stringify(data));
      if (path === '/_matrix/client/versions') {
        reply(200, {
          versions: ['v1.11'],
          unstable_features: { 'org.matrix.simplified_msc3575': true },
        });
      } else if (path === '/_matrix/client/v3/login') {
        reply(200, { flows: [{ type: 'm.login.password' }] });
      } else if (path === '/_matrix/client/v3/register' && request.method === 'POST') {
        const data = JSON.parse(await text(request));
        if (data.auth?.type === stage) {
          answers += 1;
          reply(403, {
            errcode: 'M_FORBIDDEN',
            error: 'Registration ends after this test answer.',
          });
          return;
        }
        reply(401, {
          session: 'terms-test',
          flows: [{ stages: [stage] }],
          params: { [stage]: { policies: data.username ? challenge : initial } },
        });
      } else {
        reply(404, { errcode: 'M_UNRECOGNIZED' });
      }
    });
    homeserverFixture.listen(0, '127.0.0.1');
    await once(homeserverFixture, 'listening');
    const address = homeserverFixture.address();
    assert.ok(address && typeof address === 'object');
    const fixtureUrl = encodeURIComponent(`http://127.0.0.1:${address.port}`);
    const trial = await browser.newContext({ locale: 'fr-CA' });
    try {
      const termsPage = await trial.newPage();
      termsPage.on('pageerror', (error) => errors.push(error.message));
      await termsPage.goto(`${base}/#/register/${fixtureUrl}/`);
      const form = termsPage
        .locator('form')
        .filter({ has: termsPage.locator('[name="usernameInput"]') });
      const privacy = form.getByRole('link', { name: 'Datenschutz' });
      await privacy.waitFor(PATIENCE);
      assert.equal(await privacy.getAttribute('href'), 'https://example.org/privacy-de');
      assert.equal(
        await form.getByRole('link', { name: 'Règles' }).getAttribute('href'),
        'https://example.org/rules-fr'
      );
      const checkbox = form.getByRole('checkbox', { name: "I accept the homeserver's terms" });
      if (initial === incomplete) {
        await form.getByText(missing).waitFor(PATIENCE);
        assert.equal(await checkbox.count(), 0);
      } else {
        await checkbox.check();
      }
      await form.locator('[name="usernameInput"]').fill('termstest');
      await form.locator('[name="passwordInput"]').fill('a password of the test');
      await form.locator('[name="confirmPasswordInput"]').fill('a password of the test');
      await form.getByRole('button', { name: 'Register', exact: true }).click();

      const dialog = termsPage.getByTestId('register-stage');
      if (consent === 'unavailable') {
        await dialog.getByText(missing).waitFor(PATIENCE);
        await dialog.getByRole('link', { name: 'Datenschutz' }).waitFor(PATIENCE);
        assert.equal(await dialog.getByRole('button', { name: 'Accept', exact: true }).count(), 0);
        assert.equal(answers, 0);
      } else {
        if (consent === 'again') {
          const accept = dialog.getByRole('button', { name: 'Accept', exact: true });
          await accept.waitFor(PATIENCE);
          assert.equal(answers, 0);
          await accept.click();
        }
        await termsPage.getByText('This homeserver doesn’t allow new accounts.').waitFor(PATIENCE);
        assert.equal(answers, 1);
      }
    } finally {
      homeserverFixture.close();
      await trial.close();
    }
  }
  console.log('terms consent requires every policy and applies only to the documents shown');
};

const context = await browser.newContext();
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
try {
  await run(page);
  await checkTerms();
  assert.deepEqual(errors, [], 'no errors on the page');
  console.log('register suite passed');
} finally {
  await browser.close();
}
