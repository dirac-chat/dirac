import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ channel: 'msedge', headless: true });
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
        // A membership update changes both the mounted timeline text and the open menu.
        await page.evaluate(() => window.mentionHarness.rename('RenamedAlias'));
        await highlights.locator('mark').filter({ hasText: 'RenamedAlias' }).waitFor();
        assert.deepEqual(await highlights.locator('mark').allTextContents(), [
          'me',
          'RenamedAlias',
        ]);
        await result.waitFor({ state: 'detached' });
        assert.equal(await page.getByRole('tablist').isVisible(), true);
        await page.evaluate(() => window.mentionHarness.rename('ChannelAlias'));
        await result.waitFor();
        // Clearing the room override uses the global profile, while keeping username matches.
        await page.evaluate(() => window.mentionHarness.rename(''));
        await highlights.locator('mark').filter({ hasText: 'GlobalAlias' }).waitFor();
        // The open menu no longer lists what matched only the nickname taken away.
        await result.waitFor({ state: 'detached' });
        assert.deepEqual(await highlights.locator('mark').allTextContents(), ['GlobalAlias', 'me']);
        await page.keyboard.press('Escape');
        await page.getByRole('tablist').waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        console.log(
          JSON.stringify({ mobile, indexed, roomProfile: true, rename: true, fallback: true })
        );
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
}
