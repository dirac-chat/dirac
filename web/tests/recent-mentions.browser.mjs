import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';

const engines = { chromium, firefox, webkit };
const browserName = process.env.MENTIONS_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });
try {
  for (const mobile of [false, true]) {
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
      `${process.env.MENTIONS_TEST_URL ?? 'http://127.0.0.1:8083'}/tests/recent-mentions.html${
        mobile ? '?mobile' : ''
      }`
    );
    const activate = (locator) => (mobile ? locator.tap() : locator.click());
    await activate(page.getByRole('button', { name: 'Open mentions', exact: true }));
    const tabs = page.getByRole('tablist');
    await tabs.waitFor();
    for (let i = 0; i < 6; i += 1) {
      const name = i % 2 === 0 ? '@mentions + names' : '@mentions';
      await activate(page.getByRole('tab', { name, exact: true }));
      assert.equal(
        await tabs.isVisible(),
        true,
        `Panel remains open after switch ${i + 1}, mobile=${mobile}`
      );
      assert.equal(
        await page.getByRole('tab', { name, exact: true }).getAttribute('aria-selected'),
        'true'
      );
    }
    // Reselecting a tab, arrow keys and normal dismissal must still work.
    await activate(page.getByRole('tab', { name: '@mentions', exact: true }));
    await page.getByRole('tab', { name: '@mentions', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(
      await page
        .getByRole('tab', { name: '@mentions + names', exact: true })
        .getAttribute('aria-selected'),
      'true'
    );
    await page.keyboard.press('ArrowLeft');
    assert.equal(
      await page.getByRole('tab', { name: '@mentions', exact: true }).getAttribute('aria-selected'),
      'true'
    );
    await page.keyboard.press('Escape');
    await tabs.waitFor({ state: 'detached' });
    await activate(page.getByRole('button', { name: 'Open mentions', exact: true }));
    await tabs.waitFor();
    if (mobile) await page.locator('[data-vaul-overlay]').tap({ position: { x: 10, y: 10 } });
    else await page.mouse.click(1200, 700); // Desktop popout backdrop, outside the menu.
    await tabs.waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ mobile, repeatedSwitches: 6, keyboard: true, dismissal: true }));
    await context.close();
  }
} finally {
  await browser.close();
}
