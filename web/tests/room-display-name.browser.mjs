import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.MENTIONS_TEST_BROWSER ?? 'msedge');
try {
  for (const mobile of [false, true]) {
    for (const indexed of [false, true]) {
      const context = await browser.newContext(
        mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
      );
      try {
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(
          `${
            process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
          }/tests/recent-mentions.html?roomname${indexed ? '&indexed' : ''}${
            mobile ? '&mobile' : ''
          }`
        );
        const highlights = page.getByTestId('room-name-highlights');
        await highlights.locator('mark').filter({ hasText: 'ChannelAlias' }).waitFor();
        assert.deepEqual(await highlights.locator('mark').allTextContents(), [
          'ChannelAlias',
          'me',
        ]);
        await page.getByRole('button', { name: 'Open mentions', exact: true }).click();
        const result = page.getByText(`ChannelAlias mention ${indexed ? 44 : 9}`, { exact: true });
        await result.waitFor();
        // A membership update changes both the mounted timeline text and the open list.
        await page.evaluate(() => window.mentionHarness.rename('RenamedAlias'));
        await highlights.locator('mark').filter({ hasText: 'RenamedAlias' }).waitFor();
        assert.deepEqual(await highlights.locator('mark').allTextContents(), [
          'me',
          'RenamedAlias',
        ]);
        await result.waitFor({ state: 'detached' });
        const column = page.getByRole('complementary', { name: 'Recent Mentions' });
        assert.equal(await column.isVisible(), true);
        await page.evaluate(() => window.mentionHarness.rename('ChannelAlias'));
        await result.waitFor();
        // Clearing the room override uses the global profile, while keeping username matches.
        await page.evaluate(() => window.mentionHarness.rename(''));
        await highlights.locator('mark').filter({ hasText: 'GlobalAlias' }).waitFor();
        // The open list no longer lists what matched only the nickname taken away.
        await result.waitFor({ state: 'detached' });
        assert.deepEqual(await highlights.locator('mark').allTextContents(), ['GlobalAlias', 'me']);
        await column.getByRole('switch').focus();
        await page.keyboard.press('Escape');
        await column.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        console.log(
          JSON.stringify({ mobile, indexed, roomProfile: true, rename: true, fallback: true })
        );
      } finally {
        await context.close();
      }
    }
  }
  // The nickname taken away while a history page asked for under it is still
  // on its way: the list starts over without that page, and finds what
  // mentions the global profile's name.
  for (const mobile of [false, true]) {
    const context = await browser.newContext(
      mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}
    );
    try {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(
        `${
          process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'
        }/tests/recent-mentions.html?roomname&hold${mobile ? '&mobile' : ''}`
      );
      const highlights = page.getByTestId('room-name-highlights');
      await highlights.locator('mark').filter({ hasText: 'ChannelAlias' }).waitFor();
      await page.getByRole('button', { name: 'Open mentions', exact: true }).click();
      const deadline = Date.now() + 10_000;
      while ((await page.evaluate(() => window.mentionHarness.held())) === 0) {
        assert.ok(Date.now() < deadline, 'no history page was asked for');
        await page.waitForTimeout(50);
      }
      await page.evaluate(() => window.mentionHarness.rename(''));
      await highlights.locator('mark').filter({ hasText: 'GlobalAlias' }).waitFor();
      await page.waitForTimeout(300);
      await page.evaluate(() => window.mentionHarness.release());
      await page.getByText('GlobalAlias mention 1', { exact: true }).waitFor({ timeout: 10_000 });
      assert.equal(await page.getByText('ChannelAlias mention 9', { exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      console.log(JSON.stringify({ mobile, heldPageAfterNicknameRemoved: true }));
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
