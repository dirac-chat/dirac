// The recent emoji every surface offers, on the mock backend: each context in
// the backend's order, emoji the emoji data does not know left out before the
// list is cut to length, custom emoji by their shortcode, and an open surface
// that keeps its order until it closes. On desktop and on mobile.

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
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${base}/tests/emoji-usage.html`);
    await page.locator('#freeze').waitFor();
    const set = (reaction, message) =>
      page.evaluate(([r, m]) => window.emojiUsageTests.set(r, m), [reaction, message]);
    const shows = (id, text) =>
      page.waitForFunction(
        ([selector, expected]) => document.querySelector(selector).textContent === expected,
        [`#${id}`, text]
      );

    // The shortcuts opened before the history arrived and keep their defaults.
    await shows('first-quick-reactions', '👍,❤️,😂,🎉');
    await shows('reaction', '🐙');
    assert.equal(await page.locator('#first-quick-reactions').textContent(), '👍,❤️,😂,🎉');

    // Each context in the backend's order; the presentation selector the
    // backend leaves out comes back from the emoji data.
    await set(['👍', '😂', 'not-an-emoji', 'party=mxc://example.org/party', '🎉'], ['😂', '❤']);
    await shows('reaction', '👍,😂,party=mxc://example.org/party');
    assert.equal(await page.locator('#message').textContent(), '😂,❤️');

    // An open surface keeps its order, and takes the new one when it closes.
    await page.locator('#freeze').click();
    await set(['🎉', '👍'], ['🎉']);
    await page.waitForTimeout(300);
    assert.equal(
      await page.locator('#reaction').textContent(),
      '👍,😂,party=mxc://example.org/party',
      'an open surface keeps its order'
    );
    assert.equal(await page.locator('#message').textContent(), '😂,❤️');
    await page.locator('#freeze').click();
    await shows('reaction', '🎉,👍');
    await shows('message', '🎉');

    // A message's toolbar keeps its reactions in place while the pointer is
    // anywhere on the message.
    if (!mobile) {
      const toolbar = () =>
        page.$$eval('#toolbar button', (buttons) => buttons.map((b) => b.getAttribute('title')));
      await page.evaluate(() => window.emojiUsageTests.showRow());
      await page.waitForFunction(() => document.querySelectorAll('#toolbar button').length === 4);
      const before = await toolbar();
      await page.locator('#row').hover({ position: { x: 5, y: 5 } });
      await set(['👍', '🎉'], ['🎉']);
      await page.waitForTimeout(300);
      assert.deepEqual(await toolbar(), before, 'the toolbar holds still on the message');
      await page.mouse.move(0, 0);
      await page.waitForFunction(
        (b) =>
          JSON.stringify(
            [...document.querySelectorAll('#toolbar button')].map((x) => x.getAttribute('title'))
          ) !== JSON.stringify(b),
        before
      );
    }

    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    await context.close();
  }
  console.log(
    'PASS: recent emoji by context on desktop and mobile, unknown emoji left out, custom emoji by shortcode, open surfaces keep their order'
  );
} finally {
  await browser.close();
}
