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
async function check(name, body) {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.goto(`${base}/tests/emoji-preview.html`);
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
      await page.getByRole('button', { name: /❤️/ }).click();
      await page.getByText('Person 2').waitFor();
      await page.getByText('Person 0').waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await page.getByText('Person 2').waitFor({ state: 'detached' });
    }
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
