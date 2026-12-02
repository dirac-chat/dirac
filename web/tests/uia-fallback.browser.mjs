// A step a homeserver does on a page of its own (a CAPTCHA, its terms,
// single sign-on), as registration and account changes show it. In the
// app, the page opens in the system browser: declining the app's prompt, or
// an opener that fails, leaves the step where it was, with no Continue for
// a page that never opened. In a browser, the page tells the tab when it is
// done; with two such steps in a row, only the second page answers the
// second step. The frame around the step says where it is in the flow, as
// registration and password reset show it. Needs no homeserver: the harness plays the questions, the
// page and the app's native side.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.UIA_TEST_URL ?? 'http://127.0.0.1:8096';
const engines = { chromium, firefox, webkit };
const browserName = process.env.UIA_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

/** The stand-in for a homeserver's page, one address per step. */
const pageOf = (step) => `${base}/tests/uia-fallback-page.html?step=${step}`;

const openHarness = async (context, query, errors) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/uia-fallback.html${query}`);
  await page.waitForFunction(() => window.uiaHarness !== undefined);
  return page;
};

const ask = (page, stage, fallback, round, step = 1, steps = 2) =>
  page.evaluate(
    ([s, f, r, at, of]) => window.uiaHarness.ask(s, f, r, at, of),
    [stage, fallback, round, step, steps]
  );

const buttons = (page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('button'))
      .map((b) => b.textContent)
      .filter(Boolean)
  );

const answers = (page) => page.evaluate(() => window.uiaHarness.answers);

try {
  const errors = [];

  // The app, as on Android: the page goes to the system browser.
  {
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; SM-S911U) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    });
    const page = await openHarness(context, '?app', errors);
    await ask(page, 'm.login.recaptcha', pageOf(1), 1);
    await page.getByRole('button', { name: 'Open the Page' }).waitFor();

    // Declined at the app's prompt: nothing opened, nothing to continue.
    await page.evaluate(() => {
      window.uiaHarness.confirm = false;
    });
    await page.getByRole('button', { name: 'Open the Page' }).click();
    await page.waitForTimeout(500);
    assert.deepEqual(await buttons(page), ['Open the Page']);
    assert.deepEqual(await page.evaluate(() => window.native.opened), []);

    // The opener fails: the step says so, still with no Continue.
    await page.evaluate(() => {
      window.uiaHarness.confirm = true;
      window.native.openerFails = true;
    });
    await page.getByRole('button', { name: 'Open the Page' }).click();
    await page.getByText('Dirac could not open your browser').waitFor({ timeout: 5_000 });
    assert.deepEqual(await buttons(page), ['Open the Page']);

    // It opens: then the user continues here.
    await page.evaluate(() => {
      window.native.openerFails = false;
    });
    await page.getByRole('button', { name: 'Open the Page' }).click();
    await page.getByRole('button', { name: 'Continue' }).waitFor({ timeout: 5_000 });
    assert.deepEqual(await page.evaluate(() => window.native.opened), [pageOf(1)]);
    assert.deepEqual(await answers(page), []);
    await context.close();
  }

  // A browser: the page answers the step it was opened for, and only that.
  {
    const context = await browser.newContext();
    const page = await openHarness(context, '', errors);
    await ask(page, 'm.login.recaptcha', pageOf(1), 1);
    const [first] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: 'Open the Page' }).click(),
    ]);
    await first.waitForLoadState();
    await page.getByRole('button', { name: 'Continue' }).waitFor();

    // The next step comes (the user continued, say) while the first page
    // is still open; that page then finishes.
    await ask(page, 'm.login.terms', pageOf(2), 2, 2, 3);
    await page.getByRole('button', { name: 'Open the Page' }).waitFor();
    // The frame says where the question is in the flow.
    await page.getByText('Step 2/3', { exact: true }).waitFor({ timeout: 5_000 });
    await first.evaluate(() => window.done());
    await page.waitForTimeout(500);
    assert.deepEqual(await answers(page), [], 'the first page answers nothing');

    const [second] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: 'Open the Page' }).click(),
    ]);
    await second.waitForLoadState();
    await second.evaluate(() => window.done());
    await page.waitForFunction(() => window.uiaHarness.answers.length > 0, null, {
      timeout: 5_000,
    });
    assert.deepEqual(await answers(page), [
      { round: 2, stage: 'm.login.terms', answer: { stage: 'fallback' } },
    ]);
    await context.close();
  }

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      declined: true,
      openerFailed: true,
      twoPages: true,
      stepShown: true,
    })
  );
} finally {
  await browser.close();
}
