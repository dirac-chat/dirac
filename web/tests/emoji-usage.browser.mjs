import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.EMOJI_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const base = process.env.EMOJI_TEST_URL ?? 'http://127.0.0.1:8089';
try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext(
      mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
    );
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const ready = async () => {
      await page.goto(`${base}/tests/emoji-usage.html`);
      await page.locator('#freeze').waitFor();
    };
    await ready();
    const add = (kind, key) =>
      page.evaluate(({ kind, key }) => window.emojiUsageTests.add(kind, key), { kind, key });
    await add('message', '😂');
    await add('reaction', '👍');
    await page.waitForFunction(() => document.querySelector('#reaction').textContent === '👍,😂');
    assert.equal(await page.locator('#message').textContent(), '😂,👍');
    await page.locator('#freeze').click();
    await add('reaction', '🎉');
    await add('reaction', '🎉');
    assert.equal(
      await page.locator('#reaction').textContent(),
      '👍,😂',
      'open surface holds button positions'
    );
    await page.locator('#freeze').click();
    await page.waitForFunction(() =>
      document.querySelector('#reaction').textContent.startsWith('🎉,')
    );
    const beforeReload = await page.locator('#reaction').textContent();
    await ready();
    assert.equal(
      await page.locator('#reaction').textContent(),
      beforeReload,
      'offline history survives reload'
    );
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(
    'PASS: desktop/mobile contextual ranks, stable open surfaces, and offline reload recovery'
  );
} finally {
  await browser.close();
}
