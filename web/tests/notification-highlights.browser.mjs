import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.NOTIFICATION_TEST_BROWSER ?? 'msedge',
  headless: true,
});
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(
    `${
      process.env.NOTIFICATION_TEST_URL ?? 'http://127.0.0.1:8082'
    }/tests/notification-highlights.html`
  );
  await page.locator('#code .token.keyword').waitFor();
  const marks = (id) => page.locator(`#${id} mark`).allTextContents();
  assert.deepEqual(await marks('plain'), ['Test', 'release', 'release']);
  assert.equal(
    await page.locator('#plain a').getAttribute('href'),
    'https://example.org/release?q=1'
  );
  assert.deepEqual(await marks('split'), ['re', 'lease', 'Test']);
  assert.deepEqual(await marks('pill'), ['release']);
  assert.equal(await page.locator('#pill [data-mention-id]').textContent(), '@test');
  assert.deepEqual(await marks('spoiler'), ['release']);
  assert.equal(
    await page.locator('#spoiler mark').evaluate((element) => getComputedStyle(element).color),
    'rgba(0, 0, 0, 0)'
  );
  assert.equal(
    await page
      .locator('#spoiler mark')
      .evaluate((element) => getComputedStyle(element).backgroundColor),
    'rgba(0, 0, 0, 0)'
  );
  assert.deepEqual(await marks('code'), ['release', 'Test']);
  assert.equal(await page.locator('#code code').textContent(), 'const release = "Test";');
  assert.deepEqual(await marks('attributes'), []);
  assert.deepEqual(await marks('reply'), []);
  assert.deepEqual(errors, []);
  if (process.env.NOTIFICATION_TEST_SCREENSHOT)
    await page.screenshot({ path: process.env.NOTIFICATION_TEST_SCREENSHOT, fullPage: true });
  console.log(
    'Notification highlights: links, split formatting, mention pills, spoilers, syntax colors, attributes and reply fallbacks passed.'
  );
} finally {
  await browser.close();
}
