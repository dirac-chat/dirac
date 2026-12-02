// The reaction viewer and the emoji preview on the mock backend: who reacted,
// by their names from the room's members, as a modal and as a drawer; then
// the page's own checks of taps, holds and the message's Emojis drawer.

import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { unhandled } from './support/mockBackendPage.mjs';

const browser = await chromium.launch({
  channel: process.env.EMOJI_PREVIEW_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const base = process.env.EMOJI_PREVIEW_TEST_URL ?? 'http://127.0.0.1:8082';
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/emoji-preview.html`);

  const drawer = page.locator('[data-vaul-drawer]');
  for (const { button, asDrawer } of [
    { button: 'Inspect desktop modal', asDrawer: false },
    { button: 'Inspect touch drawer', asDrawer: true },
  ]) {
    await page.getByRole('button', { name: button }).click();
    await page.getByText('Reacted with :frog:').waitFor();
    assert.equal(await drawer.count(), asDrawer ? 1 : 0, `${button}: presentation`);
    await page.getByText('Person 0').waitFor();
    await page.getByText('Person 1').waitFor();
    assert.equal(await page.getByText('Person 2').count(), 0, `${button}: the first reaction`);
    await page.getByRole('button', { name: /❤️/ }).click();
    await page.getByText('Person 2').waitFor();
    await page.getByText('Person 0').waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await page.getByText('Person 2').waitFor({ state: 'detached' });
  }

  await page.getByRole('button', { name: 'Run interaction checks' }).click();
  const status = page.getByRole('status');
  await page.waitForFunction(
    () => /^(PASS|FAIL)/.test(document.querySelector('[role="status"]')?.textContent ?? ''),
    undefined,
    { timeout: 30000 }
  );
  const result = await status.textContent();
  assert.match(result, /^PASS/, result);

  assert.deepEqual(errors, []);
  assert.deepEqual(await unhandled(page), []);
  console.log(`Reaction viewer as modal and drawer; ${result}`);
} finally {
  await browser.close();
}
