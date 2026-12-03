import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.CLIENT_LAYOUT_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const base = process.env.CLIENT_LAYOUT_TEST_URL ?? 'http://127.0.0.1:8086';
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/client-layout.html`);
  const close = page.getByRole('button', { name: 'Close navigation', exact: true });
  const open = page.getByRole('button', { name: 'Open navigation', exact: true });
  const state = page.getByTestId('nav-state');
  await state.filter({ hasText: 'closed' }).waitFor();
  assert.equal(await close.isDisabled(), true);

  for (const key of ['Enter', 'Space']) {
    await open.click();
    await state.filter({ hasText: 'open' }).waitFor();
    assert.equal(await close.isEnabled(), true);
    assert.equal(await close.getAttribute('tabindex'), '0');
    await close.focus();
    await page.keyboard.press(key);
    await state.filter({ hasText: 'closed' }).waitFor();
  }

  await open.click();
  // A tap must hit the overlay in the visible 56px sliver, not the room below it.
  await page.waitForTimeout(350);
  await page.touchscreen.tap(365, 200);
  await state.filter({ hasText: 'closed' }).waitFor();

  const cdp = await page.context().newCDPSession(page);
  async function swipe(from, to) {
    await page.waitForTimeout(350);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: from, y: 300 }],
    });
    for (let i = 1; i <= 5; i += 1) {
      await page.waitForTimeout(40);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: from + ((to - from) * i) / 5, y: 300 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(70, 285);
  await state.filter({ hasText: 'open' }).waitFor();
  await swipe(285, 70);
  await state.filter({ hasText: 'closed' }).waitFor();

  await page.getByRole('button', { name: 'Home', exact: true }).click();
  await state.filter({ hasText: 'open' }).waitFor();
  assert.equal(await close.isDisabled(), true, 'index routes must not reveal empty content');
  await swipe(285, 70);
  await state.filter({ hasText: 'open' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Client layout keyboard, touch, and index-route checks passed.');
} finally {
  await browser.close();
}
