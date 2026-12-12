// A new sign-in of the account that asks this device to verify it, as the
// page tells it. The harness (`crypto-dialogs.harness.tsx`) plays the
// backend.
//
// - beside the account it is a mark of its own, never the shield of this
//   device, which is verified, and opens the verification, also one closed
//   while it was under way;
// - a request that ran out before it was answered, perhaps while the app was
//   closed, says so when the page opens, and one press asks that device in
//   turn;
// - closed, it is told to the backend, which forgets it.
//
// Needs no homeserver.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base =
  process.env.CRYPTO_DIALOGS_TEST_URL ?? process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8099';
const engines = { chromium, firefox, webkit };
const browserName =
  process.env.CRYPTO_DIALOGS_TEST_BROWSER ?? process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
const PATIENCE = { timeout: 15_000 };

const request = (fields) => ({
  incoming: true,
  otherUserId: '@me:example.org',
  otherDeviceId: 'OTHERDEVICE',
  otherDeviceName: 'Dirac Web (Firefox on Linux)',
  phase: 'requested',
  canScan: false,
  cancelledHere: false,
  keysMismatched: false,
  deviceVerified: false,
  crossed: false,
  expired: false,
  flowId: 'flow',
  ...fields,
});
const expired = request({ phase: 'cancelled', expired: true, flowId: 'late' });

const errors = [];
const pages = [];
const open = async (phone, context = browser) => {
  const page = await context.newPage(
    context === browser
      ? { viewport: phone ? { width: 390, height: 844 } : { width: 1100, height: 800 } }
      : undefined
  );
  pages.push(page);
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/crypto-dialogs.html?view=rail${phone ? '&phone' : ''}`);
  await page.waitForFunction(() => window.cryptoDialogs !== undefined);
  await page.evaluate(() => window.cryptoDialogs.session({ verified: true, recovery: 'enabled' }));
  return page;
};
const show = (page, value) => page.evaluate((next) => window.cryptoDialogs.show(next), value);

const check = async (phone) => {
  const page = await open(phone);
  const mark = page.getByTestId('sign-in-request');
  const dialog = page.getByTestId('verification-dialog');

  // --- A request: in view at once, and marked beside the account.
  await show(page, request());
  await dialog.waitFor(PATIENCE);
  assert.equal(await dialog.getAttribute('data-phase'), 'requested');
  await mark.waitFor({ state: 'attached', ...PATIENCE });
  assert.equal(await mark.getAttribute('aria-label'), 'New Sign-In to Verify');
  assert.equal(await page.getByTestId('recovery-tab').count(), 0, 'the shield of this device');
  assert.equal(await page.getByTestId('unverified-devices-tab').count(), 0);

  // Closed while it waits: the mark opens it again.
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await mark.click(PATIENCE);
  await dialog.waitFor(PATIENCE);

  // Taken up: the mark goes with the waiting.
  await show(page, request({ phase: 'compare', emojis: [] }));
  await mark.waitFor({ state: 'detached', ...PATIENCE });
  await show(page, null);
  await dialog.waitFor({ state: 'detached', ...PATIENCE });

  // --- One that ran out, never seen live by this page.
  await show(page, expired);
  await dialog.getByTestId('verification-expired').waitFor(PATIENCE);
  assert.equal(await mark.getAttribute('data-expired'), 'true');
  await dialog.getByRole('button', { name: 'Verify', exact: true }).click(PATIENCE);
  await page.waitForFunction(() => window.cryptoDialogs.deviceAsked !== undefined);
  const asked = await page.evaluate(() => window.cryptoDialogs.deviceAsked);
  assert.equal(asked.deviceId, 'OTHERDEVICE');
  assert.equal(asked.replaces, 'late');
  // Asked: the new request takes its place.
  await show(page, request({ incoming: false, flowId: 'new', askedDevice: 'OTHERDEVICE' }));
  await page.evaluate(() => window.cryptoDialogs.answer('crypto.requestDeviceVerification', null));
  await page.getByText('Waiting for your other device...').waitFor(PATIENCE);
  assert.equal(await mark.count(), 0, 'a request this device sent is no new sign-in');

  // Closed instead: the backend is told, and it stays closed.
  await show(page, { ...expired, flowId: 'later' });
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click(PATIENCE);
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForFunction(() => window.cryptoDialogs.waiting('verification.cancel') === 1);

  // --- This device is not verified: the shield stays its own, and it asks
  // again the way it asks all.
  const unverified = await open(phone);
  await unverified.evaluate(() => window.cryptoDialogs.session({ verified: false }));
  await show(unverified, expired);
  await unverified.getByTestId('verification-expired').waitFor(PATIENCE);
  await unverified.getByRole('button', { name: 'Ask Again' }).click(PATIENCE);
  await unverified.waitForFunction(
    () => window.cryptoDialogs.waiting('verification.request') === 1
  );
  assert.equal(await unverified.getByTestId('sign-in-request').count(), 0);
};

/**
 * A prompt that opens by itself waits while a verification shows above
 * everything: opened meanwhile it lay under it, unseen, and took its presses.
 */
const checkPrompt = async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  });
  await context.addInitScript(() => {
    // The Android app, as far as the prompt asks.
    /** @type {any} */ (window).__TAURI_INTERNALS__ = {
      invoke: () => new Promise(() => undefined),
      transformCallback: () => 0,
    };
  });
  const page = await open(true, context);
  const prompt = page.getByText('Load media automatically on mobile data?');
  await show(page, request());
  const accept = page
    .getByTestId('verification-dialog')
    .getByRole('button', { name: 'Accept', exact: true });
  await accept.waitFor(PATIENCE);
  await page.evaluate(() => window.cryptoDialogs.prompt());
  await page.waitForTimeout(500);
  assert.equal(await prompt.count(), 0, 'the prompt waits');
  await accept.click(PATIENCE);
  await page.waitForFunction(() => window.cryptoDialogs.waiting('verification.accept') === 1);
  await show(page, null);
  await prompt.waitFor(PATIENCE);
  // One that shows already stays, under a request that comes then.
  await show(page, request({ flowId: 'next' }));
  await accept.click({ trial: true, ...PATIENCE });
  assert.equal(await prompt.count(), 1);
  await context.close();
};

try {
  await check(false);
  await check(true);
  await checkPrompt();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ browser: browserName, signInRequest: true }));
} catch (error) {
  const shownText = await Promise.all(
    pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => '(closed)'))
  );
  console.error(JSON.stringify({ shown: shownText, errors }, null, 2));
  throw error;
} finally {
  await browser.close();
}
