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
const box = (name) => page.getByRole('textbox', { name, exact: true });
/** What each page shows once the backend's snapshots have reached it. */
const shown = {
  room: ':cat:',
  list: 'Dogs',
  favorites: 'Cats',
  personal: ':cat:',
  unavailable: 'This pack is not here',
};
const DELETE = 'Delete the pack…';
/** Its button has the words of the row's button, which has an ellipsis. */
const question = page.getByTestId('settings-question');
const answer = (name) => question.getByRole('button', { name, exact: true });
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
  await page.getByText(shown[mode], { exact: true }).first().waitFor();
};
const relevant = async () => (await page.getByTestId('relevant').textContent()).split(',');
/** Until the packs offered in the room have one, or not. */
const relevantHas = (name, has) =>
  page.waitForFunction(
    ([wanted, there]) =>
      document
        .querySelector('[data-testid="relevant"]')
        ?.textContent?.split(',')
        .includes(wanted) === there,
    [name, has]
  );
const heldRead = () => page.waitForFunction(() => window.packManagement.heldReads() === 1);
const alerts = (text) => page.getByRole('alert').filter({ hasText: text });
const deleted = () => page.getByText('This pack was deleted', { exact: true }).waitFor();
try {
  await page.goto(`${base}/tests/pack-management.html`);
  await page.waitForFunction(() => window.packManagement);

  // Without the right to change it, a pack is there to look at.
  await mount('room', false);
  assert.equal(await button(DELETE).count(), 0, 'read-only: no delete');
  assert.equal(await page.getByRole('textbox').count(), 0, 'read-only: nothing to type in');
  assert.equal(await page.getByRole('button', { name: /^Name and details of/ }).count(), 0);
  await mount('list', false);
  await button('View Dogs').waitFor();
  assert.equal(await box('Name of the new pack').count(), 0, 'read-only: no new pack');

  // The packs of a room go when it is left and come back when it is joined,
  // with nothing else changing.
  await mount('room', true);
  assert.ok((await relevant()).includes('Cats'), 'the pack is in use before it is deleted');
  await run('membership', 'left');
  await relevantHas('Cats', false);
  await run('membership', 'joined');
  await relevantHas('Cats', true);

  await button(DELETE).click();
  await question
    .getByText('This removes the pack for everyone, including people using it in other rooms.', {
      exact: false,
    })
    .waitFor();
  await answer('Cancel').click();
  await question.waitFor({ state: 'detached' });
  assert.deepEqual(await run('writes'), []);
  await button(DELETE).click();
  await run('fail', '');
  await answer('Delete the pack').click();
  await alerts('Simulated failure').waitFor();
  assert.deepEqual(await run('writes'), []);
  await run('fail');
  await answer('Delete the pack').click();
  await deleted();
  assert.deepEqual(await run('writes'), [{ kind: 'room', key: '', content: {} }]);
  await relevantHas('Cats', false);

  // What nobody has seen is not deleted.
  await mount('room', true);
  await button(DELETE).click();
  await run('remoteChange', '', false);
  await answer('Delete the pack').click();
  await alerts('was changed elsewhere just now').waitFor();
  assert.deepEqual(await run('writes'), []);
  await answer('Cancel').click();

  // While it is being done there is nothing left to cancel, and the focus
  // stays in the question. The read of the pack waits until the suite
  // releases it.
  await mount('room', true);
  await button(DELETE).click();
  await run('hold');
  await run('fail', '');
  await answer('Delete the pack').click();
  await heldRead();
  assert.equal(await answer('Cancel').isDisabled(), true, 'busy while the read waits');
  await page.keyboard.press('Tab');
  const focusInQuestion = () =>
    page.evaluate(() => !!document.activeElement?.closest('[data-testid="settings-question"]'));
  assert.equal(await focusInQuestion(), true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.equal(await focusInQuestion(), true);
  await run('release');
  await alerts('Simulated failure').waitFor();
  assert.equal(await answer('Cancel').isEnabled(), true);
  await answer('Cancel').click();
  assert.deepEqual(await run('writes'), []);

  // The right taken away while the pack is read: the delete stops after the
  // read.
  await mount('room', true);
  await button(DELETE).click();
  await run('hold');
  await answer('Delete the pack').click();
  await heldRead();
  await run('deny');
  await button(DELETE).waitFor({ state: 'detached' });
  await run('release');
  await alerts('may not delete this pack any more').waitFor();
  assert.equal(await answer('Cancel').isEnabled(), true, 'the delete has settled');
  assert.deepEqual(await run('writes'), []);
  await answer('Cancel').click();

  // Deleted elsewhere while something of it was changed here.
  await mount('room', true);
  await box('Credits').fill('Me');
  await button('Save').waitFor();
  await run('remoteDelete');
  await deleted();
  assert.equal(await button('Save').count(), 0);
  assert.deepEqual(await run('writes'), []);

  await mount('personal', true);
  await button('Empty your pack…').click();
  await answer('Empty your pack').click();
  await page.getByText('No pictures yet', { exact: true }).waitFor();
  assert.deepEqual(await run('writes'), [
    { kind: 'account', type: 'im.ponies.user_emotes', content: {} },
  ]);
  assert.equal(await button('Empty your pack…').count(), 0, 'nothing left to empty');

  await mount('unavailable', true);
  assert.equal(await button(DELETE).count(), 0);

  // A pack taken along and deleted since can be given up.
  await mount('favorites', true);
  await run('go', 'list');
  // The page is left, not only on its way out.
  await page.getByText('Turn on a pack to use it in every room.').waitFor({ state: 'detached' });
  await run('remoteDelete');
  await run('go', 'favorites');
  await page.getByText('A pack that was deleted', { exact: true }).waitFor();
  await page.getByRole('switch', { name: 'Use A pack that was deleted everywhere' }).click();
  await page.waitForFunction(() => window.packManagement.writes().length === 1);
  const [favoriteWrite] = await run('writes');
  assert.equal(favoriteWrite.type, 'im.ponies.emote_rooms');
  assert.deepEqual(favoriteWrite.content.rooms['!packs:example.org'], {});

  // The key of a deleted pack is not used again.
  await mount('list', true);
  await button('Edit Dogs').click();
  await button(DELETE).click();
  await answer('Delete the pack').click();
  await deleted();
  await run('go', 'list');
  await page.getByText('Cats', { exact: true }).waitFor();
  assert.equal(await page.getByText('Dogs', { exact: true }).count(), 0);
  await box('Name of the new pack').fill('dogs');
  await button('Create').click();
  await page.waitForFunction(() => window.packManagement.writes().length === 2);
  const [gone, made] = await run('writes');
  assert.equal(gone.key, 'dogs');
  assert.notEqual(made.key, 'dogs');

  await page.setViewportSize({ width: 390, height: 844 });
  await mount('room', true);
  await button(DELETE).click();
  await answer('Cancel').waitFor();
  await page.waitForFunction(() =>
    document.getAnimations().every((animation) => animation.playState !== 'running')
  );
  if (process.env.PACK_MANAGEMENT_SCREENSHOT) {
    await mkdir('tmp/pack-management', { recursive: true });
    await page.screenshot({ path: process.env.PACK_MANAGEMENT_SCREENSHOT, fullPage: true });
  }
  const bounds = await answer('Delete the pack').boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844);
  await answer('Cancel').focus();
  await page.keyboard.press('Enter');
  await button(DELETE).click();
  await answer('Delete the pack').click();
  await deleted();
  assert.equal((await run('writes')).length, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(await run('unhandled'), []);
  console.log(
    'Pack management: rights, questions, failures, changes elsewhere, emptying the own pack, packs taken along, key reuse and the phone passed.'
  );
} finally {
  await browser.close();
}
