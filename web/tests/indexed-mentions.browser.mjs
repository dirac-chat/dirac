// Recent mentions of an encrypted room picked for indexing come from the
// backend's index, which the harness page plays: the mentions are in the
// index only, not in the room's timeline, and are read a page at a time as
// the list scrolls, with no live scan.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const browserName = process.env.MENTIONS_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
try {
  // Last, the index is still opening when the menu opens: it waits for it
  // rather than scanning instead.
  for (const [mobile, opening] of [
    [false, false],
    [true, false],
    [false, true],
  ]) {
    const context = await browser.newContext(
      mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
    );
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => {
      errors.push(error.message);
      console.error(error.message);
    });
    await page.goto(
      `${
        process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
      }/tests/recent-mentions.html?indexed${mobile ? '&mobile' : ''}${opening ? '&opening' : ''}`
    );
    const activate = (locator) => (mobile ? locator.tap() : locator.click());
    await activate(page.getByRole('button', { name: 'Open mentions', exact: true }));
    await page.getByRole('tablist').waitFor();
    await page.getByText('me mention 44', { exact: true }).waitFor();
    // Read from the index: nothing to scan.
    assert.equal(await page.getByRole('button', { name: 'Scan more', exact: true }).count(), 0);
    assert.equal(await page.getByRole('checkbox').count(), 0);
    await page
      .getByText('Results may be incomplete until encrypted history backfill finishes.')
      .waitFor();
    // Scrolling to the end reads the rest, down to the oldest mention.
    const oldest = page.getByText('me mention 0', { exact: true });
    for (let i = 0; i < 20 && !(await oldest.count()); i += 1) {
      await page.getByRole('tablist').evaluate((el) => {
        const scroll = el.nextElementSibling.firstElementChild;
        scroll.scrollTop = scroll.scrollHeight;
        scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      await page.waitForTimeout(150);
    }
    await oldest.waitFor();
    assert.equal(await page.getByText(/^unrelated/).count(), 0);
    if (!mobile && !opening) {
      // The room comes to wait for a deletion the index has not applied:
      // the cards on screen drop what they showed.
      await page.evaluate(() => /** @type {any} */ (window).withholdMentions());
      await oldest.waitFor({ state: 'detached', timeout: 5000 });
      assert.equal(await page.getByText(/^me mention/).count(), 0);
    }
    await page.keyboard.press('Escape');
    await page.getByRole('tablist').waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ mobile, opening, passed: true }));
    await context.close();
  }
} finally {
  await browser.close();
}
