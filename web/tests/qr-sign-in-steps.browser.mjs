// Signing in with a QR code, step by step, as the new device and as the one
// that is signed in see it: the code and the one that takes its place, the
// number typed on the side that showed the code, the approval, a failure and
// starting again, the camera on a phone, and leaving at any point. Needs no
// homeserver: the harness plays the backend.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.QR_STEPS_TEST_URL ?? 'http://127.0.0.1:8099';
const engines = { chromium, firefox, webkit };
const browserName = process.env.QR_STEPS_TEST_BROWSER ?? 'msedge';
// Only Chromium has a camera to pretend with.
const films = browserName !== 'firefox' && browserName !== 'webkit';
const args = films
  ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
  : undefined;
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true, args })
  : await chromium.launch({ channel: browserName, headless: true, args });

const errors = [];
const open = async (query, { phone = false, start = true } = {}) => {
  const page = await browser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width: 1000, height: 800 },
  });
  page.setDefaultTimeout(15_000);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/qr-sign-in.html?${query}${phone ? '&phone' : ''}`);
  await page.waitForFunction(() => /** @type {any} */ (window).qrSignIn !== undefined);
  if (start) {
    if (query.includes('view=login')) await page.getByTestId('qr-login').click();
    else await page.getByRole('button', { name: 'Link', exact: true }).click();
    await page.getByTestId('qr-sign-in').waitFor();
  }
  return page;
};
const started = (page, count) =>
  page.waitForFunction((n) => /** @type {any} */ (window).qrSignIn.attempts().length === n, count);
const tell = (page, fields, code) =>
  page.evaluate(
    ([said, seed]) => /** @type {any} */ (window).qrSignIn.tell(said, seed ?? undefined),
    [fields, code]
  );
const phase = (page, name) =>
  page.locator(`[data-testid="qr-sign-in"][data-phase="${name}"]`).waitFor();
const close = async (page) => {
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  await page.close();
};
const picture = (page) => page.getByTestId('qr-sign-in').getByTestId('verification-qr-code');

try {
  // The new device shows the code.
  {
    const page = await open('view=login');
    await started(page, 1);
    await page.getByTestId('qr-code-loading').waitFor();
    // What the one before left in the stream is not this one's.
    await page.evaluate(() =>
      /** @type {any} */ (window).qrSignIn.tellOld({ phase: 'failed', failure: 'expired' })
    );
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId('qr-failure').count(), 0, 'an older one is not shown');
    await tell(page, { phase: 'showCode' }, 7);
    await picture(page).waitFor();
    // A fresh code takes the place of one about to run out, with nothing in between.
    await page.evaluate(() => {
      /** @type {any} */ (window).emptied = 0;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="qr-code-loading"]'))
          /** @type {any} */ (window).emptied += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
    await tell(page, { phase: 'showCode' }, 8);
    await page.waitForTimeout(100);
    assert.equal(
      await page.evaluate(() => /** @type {any} */ (window).emptied),
      0,
      'the code stays until the next'
    );
    assert.equal(
      (await page.evaluate(() => /** @type {any} */ (window).qrSignIn.attempts())).length,
      1
    );

    await tell(page, { phase: 'enterCheckCode' });
    const input = page.getByTestId('qr-check-input');
    await input.waitFor();
    const go = page.getByRole('button', { name: 'Continue' });
    assert.ok(await go.isDisabled(), 'no number yet');
    await input.pressSequentially('4x27');
    assert.equal(await input.inputValue(), '42', 'two digits and nothing else');
    await go.click();
    await page.waitForFunction(() => /** @type {any} */ (window).qrSignIn.codes().length === 1);
    const [attempt] = await page.evaluate(() => /** @type {any} */ (window).qrSignIn.attempts());
    assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).qrSignIn.codes()), [
      { attempt: attempt.attempt, code: '42' },
    ]);

    await tell(page, { phase: 'approve', userCode: 'ABC123' });
    await page.getByTestId('qr-user-code').waitFor();
    assert.equal(await page.getByTestId('qr-user-code').innerText(), 'ABC123');
    await tell(page, { phase: 'finishing' });
    await phase(page, 'finishing');

    // It fails, says why, and starts again as another sign-in.
    await page.evaluate(() =>
      /** @type {any} */ (window).qrSignIn.fail('wrongCheckCode', 'not shown')
    );
    await page.getByTestId('qr-failure').waitFor();
    assert.match(await page.getByTestId('qr-failure').innerText(), /not the number/);
    await page.getByTestId('qr-again').click();
    await started(page, 2);
    await page.getByTestId('qr-code-loading').waitFor();
    const names = (await page.evaluate(() => /** @type {any} */ (window).qrSignIn.attempts())).map(
      (a) => a.attempt
    );
    assert.notEqual(names[0], names[1]);
    assert.deepEqual(
      await page.evaluate(() => /** @type {any} */ (window).qrSignIn.canceled()),
      []
    );
    // Closing ends the one under way, and only that one.
    await page.keyboard.press('Escape');
    await page.getByTestId('qr-sign-in').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).qrSignIn.canceled()), [
      names[1],
    ]);
    await close(page);
    console.log('the new device shows the code');
  }

  // The signed-in device shows the code, approves, and is told it worked.
  {
    const page = await open('');
    await started(page, 1);
    await tell(page, { phase: 'showCode' }, 9);
    await picture(page).waitFor();
    await tell(page, { phase: 'approve', approvalUrl: `${base}/tests/qr-sign-in.html?approved` });
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.getByTestId('qr-approve').click(),
    ]);
    assert.match(popup.url(), /approved|about:blank/);
    await popup.close();
    await page.getByText('Waiting for your approval').waitFor();
    await page.getByRole('button', { name: 'Open the Page Again' }).waitFor();
    await page.evaluate(() => /** @type {any} */ (window).qrSignIn.done());
    await page.getByTestId('qr-done').click();
    await page.getByTestId('qr-sign-in').waitFor({ state: 'detached' });
    assert.deepEqual(
      await page.evaluate(() => /** @type {any} */ (window).qrSignIn.canceled()),
      [],
      'one that is through is not canceled'
    );
    await close(page);
    console.log('the signed-in device shows the code');
  }

  // Where the homeserver offers nothing, nothing is offered.
  for (const view of ['view=login&none', 'none']) {
    const page = await open(view, { start: false });
    await page.waitForTimeout(500);
    assert.equal(await page.getByTestId('qr-login').count(), 0);
    assert.equal(await page.getByTestId('link-new-device').count(), 0);
    await close(page);
  }
  console.log('not offered where the homeserver does not');

  if (films) {
    for (const view of ['view=login', '']) {
      // A phone opens with the camera, and makes no code it was not asked for.
      const page = await open(view, { phone: true });
      await page.locator('video').waitFor();
      await page.waitForTimeout(500);
      assert.deepEqual(
        await page.evaluate(() => /** @type {any} */ (window).qrSignIn.attempts()),
        []
      );
      await page.getByTestId('qr-other-way').click();
      await started(page, 1);
      await tell(page, { phase: 'showCode' }, 7);
      await picture(page).waitFor();
      // Back to the camera: the code that was shown is given up.
      await page.getByTestId('qr-other-way').click();
      await page.locator('video').waitFor();
      assert.equal(
        (await page.evaluate(() => /** @type {any} */ (window).qrSignIn.canceled())).length,
        1
      );
      // The phone's back gesture leaves.
      await page.goBack();
      await page.getByTestId('qr-sign-in').waitFor({ state: 'detached' });
      await close(page);
    }
    // A homeserver where only the other device can show one.
    const page = await open('view=login&no-show');
    await page.locator('video').waitFor();
    assert.equal(await page.getByTestId('qr-other-way').count(), 0);
    await close(page);
    console.log('the camera');
  }

  assert.deepEqual(errors, []);
  console.log('qr-sign-in-steps: passed');
} finally {
  await browser.close();
}
