import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.NOTIFICATION_TEST_BROWSER ?? 'msedge');
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(
    `${
      process.env.NOTIFICATION_TEST_URL ?? 'http://127.0.0.1:8082'
    }/tests/notification-highlights.html`
  );
  await page
    .locator('#code .token.keyword')
    .waitFor()
    .catch((error) => {
      throw new Error(`${error.message}\nPage errors: ${errors.join('\n')}`);
    });
  await page.locator('#code mark').first().waitFor();
  const marks = (id) => page.locator(`#${id} mark`).allTextContents();
  assert.deepEqual(await marks('family'), ['👩‍👩‍👧‍👦']);
  assert.ok(
    (await page.locator('#family mark span').allTextContents()).every((text) => text === '👩‍👩‍👧‍👦')
  );
  assert.deepEqual(await marks('image-boundary'), []);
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
  assert.equal(await page.locator('#plain-pill [data-mention-id]').textContent(), '@test');
  assert.equal(
    await page.locator('#code-plain code').textContent(),
    'a || b;\n<span data-mx-spoiler>literal</span>\nfirst\nsecond'
  );
  assert.equal(
    await page.locator('#code-plain [data-mx-spoiler], #code-pipes [data-mx-spoiler]').count(),
    0
  );
  assert.equal(await page.locator('#code-pipes code').textContent(), '||release||');
  for (const id of ['inline-code-plain', 'bare-pre-plain', 'nested-code-plain']) {
    assert.equal(
      await page.locator(`#${id} code`).textContent(),
      'reference ||release||\n<b>literal</b> plain https://example.org release notes Test'
    );
    assert.equal(
      await page.locator(`#${id} a, #${id} [data-mx-spoiler], #${id} code b`).count(),
      0
    );
    assert.deepEqual(await marks(id), ['release', 'release', 'Test']);
    assert.equal(
      (await page.locator(`#${id} span[class*="highlightText"]`).allTextContents()).join(''),
      'release notes'
    );
  }
  for (const id of ['search-plain', 'search-html', 'search-code']) {
    assert.equal(
      (await page.locator(`#${id} span[class*="highlightText"]`).allTextContents()).join(''),
      'release notes'
    );
  }
  assert.equal(
    (await page.locator('#search-link span[class*="highlightText"]').allTextContents()).join(''),
    'see https://example.org/release'
  );
  // A blocked sender gets zero inline marks and no highlighted self-mention
  // pill, while keeping the clickable pill and explicit search highlights.
  assert.deepEqual(await marks('blocked-sender'), []);
  assert.equal(await page.locator('#blocked-sender [data-mention-id]').textContent(), '@test');
  assert.equal(await page.locator('#blocked-sender [data-mention-highlight="true"]').count(), 0);
  assert.equal(
    (await page.locator('#blocked-sender span[class*="highlightText"]').allTextContents()).join(''),
    'release notes'
  );
  assert.equal(await page.locator('#pill [data-mention-highlight="true"]').count(), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
  if (process.env.NOTIFICATION_TEST_SCREENSHOT)
    await page.screenshot({ path: process.env.NOTIFICATION_TEST_SCREENSHOT, fullPage: true });
  console.log(
    'Notification highlights: links, split formatting, mention pills, spoilers, syntax colors, attributes and reply fallbacks passed.'
  );
} finally {
  await browser.close();
}
