import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.PACK_TEST_BROWSER ?? 'msedge');
const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const base = process.env.PACK_TEST_URL ?? 'http://127.0.0.1:8082';
const run = (method, ...args) =>
  page.evaluate(({ method, args }) => window.packManagement[method](...args), { method, args });
const button = (name) => page.getByRole('button', { name, exact: true });
/** What each page shows once the backend's snapshots have reached it. */
const shown = { room: 'Cats', list: 'Dogs', favorites: 'Cats', personal: 'Personal' };
/**
 * Mounts a page and waits until it shows its packs and the user's power
 * level, so that what a check finds missing is missing from a rendered page.
 */
const mount = async (mode, editable) => {
  await run('mount', mode, editable);
  await page
    .getByTestId('power')
    .filter({ hasText: editable ? '100' : '0' })
    .waitFor();
  if (shown[mode]) await page.getByText(shown[mode], { exact: true }).first().waitFor();
};
const relevant = async () => (await page.getByTestId('relevant').textContent()).split(',');
const heldRead = () => page.waitForFunction(() => window.packManagement.heldReads() === 1);
const alerts = (text) => page.getByRole('alert').filter({ hasText: text });
try {
  await page.goto(`${base}/tests/pack-management.html`);
  await page.waitForFunction(() => window.packManagement);
  await mount('room', false);
  assert.equal(await button('Delete pack…').count(), 0, 'read-only: no delete');
  assert.equal(await button('Edit').count(), 0, 'read-only: no edit');
  await mount('room', true);
  assert.ok((await relevant()).includes('Cats'), 'the pack is in use before it is deleted');
  // The packs of a room go when it is left and come back when it is joined,
  // with nothing else changing.
  const relevantHas = (name, has) =>
    page.waitForFunction(
      ([n, h]) =>
        document.querySelector('[data-testid="relevant"]')?.textContent?.split(',').includes(n) ===
        h,
      [name, has]
    );
  await run('membership', 'left');
  await relevantHas('Cats', false);
  await run('membership', 'joined');
  await relevantHas('Cats', true);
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
  await page.waitForFunction(
    () =>
      !document.querySelector('[data-testid="relevant"]')?.textContent?.split(',').includes('Cats')
  );

  await mount('room', true);
  await button('Delete pack…').click();
  await run('remoteChange', '', false);
  await button('Delete pack').click();
  await page.getByRole('alert').filter({ hasText: 'changed since you selected' }).waitFor();
  assert.deepEqual(await run('writes'), []);
  await button('Cancel').click();

  // A slow failed request must retain keyboard focus even when all buttons
  // are disabled. FocusTrap options are initialized before busy becomes true.
  // The read of the pack waits until the suite releases it.
  await mount('room', true);
  await button('Delete pack…').click();
  await run('hold');
  await run('fail', '');
  await button('Delete pack').click();
  await heldRead();
  assert.equal(await button('Cancel').isDisabled(), true, 'busy while the read waits');
  await page.keyboard.press('Tab');
  const focusInConfirmation = () =>
    page.evaluate(
      () => !!document.activeElement?.closest('[aria-label="Delete pack"][tabindex="-1"]')
    );
  assert.equal(await focusInConfirmation(), true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.equal(await focusInConfirmation(), true);
  await run('release');
  await alerts('Simulated failure').waitFor();
  assert.equal(await button('Cancel').isEnabled(), true);
  await button('Cancel').click();
  assert.deepEqual(await run('writes'), []);

  // Permission taken away while the pack is read: the delete stops after the
  // read, beside the page's own notice that the permission is gone.
  await mount('room', true);
  await button('Delete pack…').click();
  await run('hold');
  await button('Delete pack').click();
  await heldRead();
  await run('deny');
  await alerts('permission').waitFor();
  await run('release');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('[role="alert"]')].filter((a) =>
        a.textContent.includes('permission')
      ).length === 2
  );
  assert.equal(await button('Cancel').isEnabled(), true, 'the delete has settled');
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
  await page.waitForFunction(() =>
    document.getAnimations().every((animation) => animation.playState !== 'running')
  );
  if (process.env.PACK_MANAGEMENT_SCREENSHOT) {
    await mkdir('tmp/pack-management', { recursive: true });
    await page.screenshot({ path: process.env.PACK_MANAGEMENT_SCREENSHOT, fullPage: true });
  }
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
