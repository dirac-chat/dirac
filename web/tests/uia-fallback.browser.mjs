// A step a homeserver does on a page of its own (a CAPTCHA, its terms,
// single sign-on), as registration and account changes show it. In the
// app, the page opens in the system browser: declining the app's prompt, or
// an opener that fails, leaves the step where it was, with no Continue for
// a page that never opened. The page has no way back to the tab: the step goes
// on by Continue, and once by itself as the user comes back; with two such
// steps in a row, coming back from the first page answers nothing of the
// second step. The frame around the step says where it is in the flow, as
// registration and password reset show it. Needs no homeserver: the harness plays the questions, the
// page and the app's native side.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const base = process.env.UIA_TEST_URL ?? 'http://127.0.0.1:8096';
const browserName = process.env.UIA_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);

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

/** The user comes back to the tab, or the app, as the browser tells it. */
const comeBack = async (page) => {
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForTimeout(200);
};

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

    // Back in the app the homeserver is asked, once.
    await comeBack(page);
    await comeBack(page);
    assert.deepEqual(await answers(page), [
      { round: 1, stage: 'm.login.recaptcha', answer: { stage: 'fallback' } },
    ]);
    // It is not through: nothing is said of what nobody pressed.
    await page.evaluate(() => window.uiaHarness.refuse('Not through yet'));
    await page.waitForTimeout(200);
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.evaluate(() => window.uiaHarness.refuse('Not through yet'));
    await page.getByRole('alert').getByText('Not through yet').waitFor();
    assert.equal((await answers(page)).length, 2);
    await context.close();
  }

  // A browser: the page has no way back, and only a return from the page of
  // a step answers it.
  {
    const context = await browser.newContext();
    const page = await openHarness(context, '', errors);
    await ask(page, 'm.login.recaptcha', pageOf(1), 1);
    const [first] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: 'Open the Page' }).click(),
    ]);
    await first.waitForURL(pageOf(1));
    assert.equal(await first.evaluate(() => window.opener), null);
    await page.getByRole('button', { name: 'Continue' }).waitFor();

    // The next step comes (the user continued, say) while the first page
    // is still open; that page then finishes.
    await ask(page, 'm.login.terms', pageOf(2), 2, 2, 3);
    await page.getByRole('button', { name: 'Open the Page' }).waitFor();
    // The frame says where the question is in the flow.
    await page.getByText('Step 2/3', { exact: true }).waitFor({ timeout: 5_000 });
    await first.evaluate(() => window.done());
    await comeBack(page);
    assert.deepEqual(await answers(page), [], 'the first page answers nothing');

    const [second] = await Promise.all([
      context.waitForEvent('page'),
      page.getByRole('button', { name: 'Open the Page' }).click(),
    ]);
    await second.waitForURL(pageOf(2));
    await second.evaluate(() => window.done());
    await page.waitForTimeout(200);
    assert.deepEqual(await answers(page), [], 'nor does the second by itself');
    await comeBack(page);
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
