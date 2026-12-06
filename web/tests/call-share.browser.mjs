// The host's Share controls: the call view's and the status bar's. A call
// whose frame was loaded without screen sharing (the macOS app whose web
// engine cannot keep it to the call, Android, a browser without it) shows
// neither. Where it is offered both show it, follow Element Call's own Share
// as the host presses it, and go the moment Element Call's footer goes (a
// direct call the other person left, its error page) or the user presses End,
// without waiting for Element Call. Needs no homeserver.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.CALL_SHARE_TEST_URL ?? 'http://127.0.0.1:8096';
const engines = { chromium, firefox, webkit };
const browserName = process.env.CALL_SHARE_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

/** The host's Share buttons in each control, by their accessible names. */
const shares = (page) =>
  page.evaluate(() => {
    const read = (id) =>
      Array.from(document.querySelectorAll(`#${id} button`))
        .map((b) => b.getAttribute('aria-label'))
        .filter((label) => label === 'Start Screenshare' || label === 'Stop Screenshare');
    return { view: read('view'), status: read('status') };
  });

const settle = (page) => page.waitForTimeout(150);

try {
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/call-share.html`);
  await page.waitForFunction(() => window.callShareHarness !== undefined);

  // Not offered: no Share anywhere, so no icon that does nothing.
  await page.evaluate(() => window.callShareHarness.mount(false));
  await page.locator('#view').getByRole('button', { name: 'End', exact: true }).waitFor();
  assert.deepEqual(await shares(page), { view: [], status: [] }, 'not offered');
  assert.deepEqual(errors, [], 'the controls render');

  // Offered: both controls show Start, press Element Call's Share, and follow its state.
  await page.evaluate(() => window.callShareHarness.mount(true));
  assert.deepEqual(
    await shares(page),
    { view: ['Start Screenshare'], status: ['Start Screenshare'] },
    'offered'
  );
  await page.locator('#view button[aria-label="Start Screenshare"]').click();
  await settle(page);
  assert.equal(await page.evaluate(() => window.callShareHarness.frameKind()), 'primary');
  assert.deepEqual(
    await shares(page),
    { view: ['Stop Screenshare'], status: ['Stop Screenshare'] },
    'sharing'
  );
  await page.locator('#status button[aria-label="Stop Screenshare"]').click();
  await settle(page);
  assert.deepEqual(
    await shares(page),
    { view: ['Start Screenshare'], status: ['Start Screenshare'] },
    'stopped'
  );

  // Element Call's footer goes while sharing: Share goes from both, not left on Stop.
  await page.locator('#view button[aria-label="Start Screenshare"]').click();
  await settle(page);
  await page.evaluate(() => window.callShareHarness.removeFooter());
  await settle(page);
  assert.deepEqual(await shares(page), { view: [], status: [] }, 'footer gone');

  // End while sharing, with Element Call slow to answer: Share goes at once from both.
  await page.evaluate(() => window.callShareHarness.mount(true));
  await page.locator('#view button[aria-label="Start Screenshare"]').click();
  await settle(page);
  await page.locator('#view').getByRole('button', { name: 'End', exact: true }).click();
  await settle(page);
  assert.deepEqual(await shares(page), { view: [], status: [] }, 'after End in the call view');

  // The same from the status bar's End.
  await page.evaluate(() => window.callShareHarness.mount(true));
  await page.locator('#status button[aria-label="Start Screenshare"]').click();
  await settle(page);
  await page.locator('#status').getByRole('button', { name: 'End', exact: true }).click();
  await settle(page);
  assert.deepEqual(await shares(page), { view: [], status: [] }, 'after End in the status bar');

  assert.deepEqual(errors, []);
  console.log('call-share: Share shown only while the call offers it, in both host controls');
} finally {
  await browser.close();
}
