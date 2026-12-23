// Recent mentions of an encrypted room picked for indexing come from the
// backend's index, which the harness page plays: the mentions are in the
// index only, not in the room's timeline, and are read a page at a time as
// the list scrolls, with no live scan.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browserName = process.env.MENTIONS_TEST_BROWSER ?? 'msedge';
const browser = await openHarnessBrowser(browserName);
try {
  // Last, the index is still opening when the list opens: it waits for it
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
    const column = page.getByRole('complementary', { name: 'Recent Mentions' });
    await column.waitFor();
    await page.getByText('me mention 44', { exact: true }).waitFor();
    // Read from the index: nothing to scan.
    assert.equal(await column.getByRole('button', { name: 'Search further back' }).count(), 0);
    // Scrolling to the end reads the rest, down to the oldest mention.
    const oldest = page.getByText('me mention 0', { exact: true });
    for (let i = 0; i < 20 && !(await oldest.count()); i += 1) {
      await page.getByTestId('beside-list').evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = scroll.scrollHeight;
        scroll.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      await page.waitForTimeout(150);
    }
    await oldest.waitFor();
    assert.equal(await page.getByText(/^unrelated/).count(), 0);
    // At its end, the list says what may be missing.
    await column.getByText('Older messages are still being indexed.').waitFor();
    if (!mobile && !opening) {
      // The room comes to wait for a deletion the index has not applied: the
      // rows are asked for again, and go on showing what they said.
      const reads = () =>
        page.evaluate(
          () => window.mockBackend.calls().filter((c) => c.method === 'room.mention').length
        );
      const before = await reads();
      await page.evaluate(() => /** @type {any} */ (window).withholdMentions());
      await page.waitForTimeout(500);
      assert.ok((await reads()) > before, 'the rows were read again');
      assert.equal(await oldest.count(), 1);
      assert.equal(await column.getByText('This message could not be loaded.').count(), 0);
    }
    await column.getByRole('switch').focus();
    await page.keyboard.press('Escape');
    await column.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ mobile, opening, passed: true }));
    await context.close();
  }
} finally {
  await browser.close();
}
