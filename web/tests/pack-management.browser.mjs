import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  channel: process.env.PACK_TEST_BROWSER ?? 'msedge',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const base = process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082';
const run = (method, ...args) =>
  page.evaluate(({ method, args }) => window.packManagement[method](...args), { method, args });
const button = (name) => page.getByRole('button', { name, exact: true });
const mount = async (mode, editable) => {
  await run('mount', mode, editable);
  await page.waitForTimeout(120);
};
try {
  await page.goto(`${base}/tests/pack-management.html`);
  await page.waitForFunction(() => window.packManagement);
  await mount('room', false);
  assert.equal(await button('Delete pack…').count(), 0);
  await mount('room', true);
  await button('Delete pack…').click();
  await page.getByText('This affects everyone using this pack.', { exact: false }).waitFor();
  await button('Cancel').click();
  assert.deepEqual(await run('writes'), []);
  await button('Delete pack…').click();
  await run('fail', '');
  await button('Delete pack').click();
  await page.getByRole('alert').filter({ hasText: 'Simulated failure' }).waitFor();
  assert.deepEqual(await run('writes'), []);
  await run('fail');
  await button('Delete pack').click();
  await page.getByTestId('closed').waitFor();
  assert.deepEqual(await run('writes'), [{ kind: 'room', key: '', content: {} }]);
  assert.equal((await page.getByTestId('relevant').textContent()).includes('Cats'), false);

  await mount('room', true);
  await button('Delete pack…').click();
  await run('remoteChange', '', false);
  await button('Delete pack').click();
  await page.getByRole('alert').filter({ hasText: 'changed since you selected' }).waitFor();
  assert.deepEqual(await run('writes'), []);
  await button('Cancel').click();

  // A slow failed request must retain keyboard focus even when all buttons
  // are disabled. FocusTrap options are initialized before busy becomes true.
  await mount('room', true);
  await button('Delete pack…').click();
  await run('delay', 2500);
  await run('fail', '');
  await button('Delete pack').click();
  await page.keyboard.press('Tab');
  const focusInConfirmation = () =>
    page.evaluate(
      () => !!document.activeElement?.closest('[aria-label="Delete pack"][tabindex="-1"]')
    );
  assert.equal(await focusInConfirmation(), true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.equal(await focusInConfirmation(), true);
  await page.getByRole('alert').filter({ hasText: 'Simulated failure' }).waitFor();
  assert.equal(await button('Cancel').isEnabled(), true);
  await button('Cancel').click();
  assert.deepEqual(await run('writes'), []);

  await mount('room', true);
  await button('Delete pack…').click();
  await run('delay', 500);
  await button('Delete pack').click();
  await run('deny');
  await page.getByRole('alert').filter({ hasText: 'permission' }).first().waitFor();
  await page.waitForTimeout(600);
  assert.deepEqual(await run('writes'), []);
  await button('Cancel').click();

  await mount('room', true);
  await button('Edit').first().click();
  assert.equal(await button('Delete pack…').count(), 0);
  await run('remoteDelete');
  await page.getByRole('status').filter({ hasText: 'deleted or is unavailable' }).waitFor();
  assert.equal(await button('Apply Changes').count(), 0);

  await mount('personal', true);
  await button('Reset personal pack…').click();
  await button('Reset personal pack').click();
  await page.getByTestId('closed').waitFor();
  assert.equal((await run('writes'))[0].type, 'im.ponies.user_emotes');
  assert.deepEqual((await run('writes'))[0].content, {});
  await page.getByText('Your personal pack is empty.', { exact: false }).waitFor();
  await button('View').click();
  assert.equal(await button('Reset personal pack…').isDisabled(), true);

  await mount('unavailable', true);
  await page.getByRole('status').filter({ hasText: "pack's room is unavailable" }).waitFor();
  assert.equal(await button('Reset personal pack…').count(), 0);

  await mount('favorites', true);
  await run('remoteDelete');
  await page.getByText('Pack deleted', { exact: true }).waitFor();
  assert.equal(await button('View').count(), 0);
  await button('Remove from favorites').click();
  await button('Apply Changes').click();
  await page.waitForFunction(() => window.packManagement.writes().length === 1);
  const favoriteWrite = (await run('writes'))[0];
  assert.equal(favoriteWrite.type, 'im.ponies.emote_rooms');
  assert.deepEqual(favoriteWrite.content.rooms['!packs:example.org'], {});

  await mount('list', true);
  await button('Delete…').nth(0).click();
  await button('Delete…').nth(0).click();
  await run('fail', 'dogs');
  await button('Delete packs').click();
  await page.getByText('Simulated failure: dogs', { exact: false }).waitFor();
  assert.equal((await run('writes')).length, 1);
  await page.getByText('1 deleted. Selected: Dogs.', { exact: true }).waitFor();
  await run('fail');
  await button('Delete packs').click();
  await page.waitForFunction(() => window.packManagement.writes().length === 2);
  assert.deepEqual(
    (await run('writes')).map((w) => w.key),
    ['', 'dogs']
  );
  await page.getByText('No Packs', { exact: true }).waitFor();
  await page.locator('input[name="nameInput"]').fill('dogs');
  await button('Create').click();
  await page.waitForFunction(() => window.packManagement.writes().length === 3);
  assert.notEqual((await run('writes'))[2].key, 'dogs');

  await page.setViewportSize({ width: 390, height: 844 });
  await mount('room', true);
  await button('Delete pack…').click();
  await button('Cancel').waitFor();
  await page.waitForTimeout(500);
  await mkdir('tmp/pack-management', { recursive: true });
  await page.screenshot({ path: 'tmp/pack-management/mobile-confirmation.png', fullPage: true });
  assert.ok(await button('Delete pack').isVisible());
  const bounds = await button('Delete pack').boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844);
  await button('Cancel').focus();
  await page.keyboard.press('Enter');
  await button('Delete pack…').click();
  await button('Delete pack').click();
  await page.getByTestId('closed').waitFor();
  assert.equal((await run('writes')).length, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(await run('unhandled'), []);
  console.log(
    'Pack management: permission, confirmation, failures, stale state, personal reset, favorites, bulk retry, key reuse, and mobile checks passed.'
  );
} finally {
  await browser.close();
}
