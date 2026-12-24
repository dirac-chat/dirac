// The reaction viewer and the emoji preview on the mock backend: who reacted,
// by their names from the room's members, as a modal and as a drawer; and, as
// a case of their own, the page's checks of taps, holds and the message's
// Emojis drawer.

import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.EMOJI_PREVIEW_TEST_BROWSER ?? 'msedge');
const base = process.env.EMOJI_PREVIEW_TEST_URL ?? 'http://127.0.0.1:8082';
const failures = [];

const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });

/** Runs one case on a page of its own, so that a failure leaves the others to run. */
async function check(name, body, query = '') {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`${base}/tests/emoji-preview.html${query}`);
    const detail = await body(page);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
    console.log(`PASS ${name}${detail ? `: ${detail}` : ''}`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}`);
    console.log(error);
  } finally {
    await page.close();
  }
}

try {
  await check('reaction viewer: modal and touch drawer', async (page) => {
    const drawer = page.locator('[data-vaul-drawer]');
    for (const { button, asDrawer } of [
      { button: 'Inspect desktop modal', asDrawer: false },
      { button: 'Inspect touch drawer', asDrawer: true },
    ]) {
      await page.getByRole('button', { name: button }).click();
      await page.getByText('Reacted with :frog:').waitFor();
      assert.equal(await drawer.count(), asDrawer ? 1 : 0, 'presentation');
      await page.getByText('Person 0').waitFor();
      await page.getByText('Person 1').waitFor();
      assert.equal(await page.getByText('Person 2').count(), 0, 'the first reaction');
      await page.getByRole('tab', { name: /❤️/ }).click();
      await page.getByText('Person 2').waitFor();
      await page.getByText('Person 0').waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await page.getByText('Person 2').waitFor({ state: 'detached' });
    }
  });

  /** Opens the emojis of the message, and tells where they stand once they are at rest. */
  const openEmojis = async (page) => {
    await page.getByRole('button', { name: 'Inspect message menu' }).click();
    await page.getByRole('button', { name: 'View emojis' }).click();
    const heading = page
      .getByRole('heading', { name: 'Emojis' })
      .or(page.getByText('Emojis', { exact: true }));
    await heading.first().waitFor();
    await page
      .locator('[data-vaul-drawer]')
      .filter({ hasText: 'View emojis' })
      .waitFor({ state: 'detached' });
    const close = page.getByRole('button', { name: 'Close emojis' });
    let last;
    for (;;) {
      const at = await close.boundingBox();
      if (last && at && Math.abs(at.y - last.y) < 0.5) break;
      last = at;
      await page.waitForTimeout(100);
    }
    return page.evaluate(() => {
      const button = document.querySelector('[aria-label="Close emojis"]');
      let box = button;
      while (!box.textContent.includes(':second:')) box = box.parentElement;
      const { top, bottom, left, right } = box.getBoundingClientRect();
      return {
        above: top,
        below: window.innerHeight - bottom,
        before: left,
        after: window.innerWidth - right,
      };
    });
  };

  await check('the emojis of a message: a window in the middle on a computer', async (page) => {
    const at = await openEmojis(page);
    assert.equal(await page.locator('[data-vaul-drawer]').count(), 0, 'no sheet');
    assert.ok(
      Math.abs(at.above - at.below) <= 2,
      `in the middle of the height: ${JSON.stringify(at)}`
    );
    assert.ok(
      Math.abs(at.before - at.after) <= 2,
      `in the middle of the width: ${JSON.stringify(at)}`
    );
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Close emojis' }).waitFor({ state: 'detached' });
  });

  await check(
    'the emojis of a message: a sheet at the bottom on a phone',
    async (page) => {
      const at = await openEmojis(page);
      assert.equal(await page.locator('[data-vaul-drawer]').count(), 1, 'a sheet');
      assert.ok(at.below < 40, `at the bottom: ${JSON.stringify(at)}`);
    },
    '?phone'
  );

  await check('in a sheet, rows are as high as each other, and buttons too', async (page) => {
    await page.getByRole('button', { name: 'Inspect a sheet' }).click();
    const sheet = page.locator('[data-vaul-drawer]');
    const heightOf = async (name) =>
      Math.round((await sheet.getByRole('button', { name, exact: true }).boundingBox()).height);
    const rows = [await heightOf('Row'), await heightOf('Row with an icon')];
    assert.deepEqual(rows, [48, 48], 'rows of a menu');
    const buttons = [
      await heightOf('Button'),
      await heightOf('Button with an icon'),
      await heightOf('Busy button'),
    ];
    assert.deepEqual(buttons, [32, 32, 32], 'buttons');
  });

  await check('interaction checks', async (page) => {
    await page.getByRole('button', { name: 'Run interaction checks' }).click();
    await page.waitForFunction(
      () => /^(PASS|FAIL)/.test(document.querySelector('[role="status"]')?.textContent ?? ''),
      undefined,
      { timeout: 30000 }
    );
    const result = await page.getByRole('status').textContent();
    assert.match(result, /^PASS/, result);
    return result;
  });
} finally {
  await browser.close();
}
assert.deepEqual(failures, [], `failed: ${failures.join(', ')}`);
