// Adding rooms and spaces one is in to a space: what is offered, finding and
// picking, what is written for it, and what becomes of those that fail. On the
// page of `main-view-timeline`; no homeserver.
//
// MAIN_VIEW_SHOTS is a directory to leave pictures of every state in.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const at = '/home/!harbor:example.org';
const GUILD = '!guild:example.org';
const ADDED = { auto_join: false, suggested: false, via: ['example.org'] };

const shots = process.env.MAIN_VIEW_SHOTS;
const shot = async (view, name) => {
  if (shots) await view.page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
};

const open = async (view, what = 'Existing room') => {
  const { page } = view;
  await view.message('See you at the pier').waitFor();
  await page
    .getByRole('button', { name: /^Makers Guild/ })
    .first()
    .click();
  await view.link('Browse Rooms').click();
  await view.button('Add to Makers Guild').click();
  await page.getByRole('menuitem', { name: what, exact: true }).click();
  await view.page.getByText('Add Existing').last().waitFor();
};
// On a phone what is laid over the page stands beside the place it has in a window.
const choose = (view, name) => view.page.getByRole('button', { name, exact: true }).click();
const item = (view, name) =>
  view.page
    .locator('button[data-room-id]')
    .and(view.page.getByRole('button', { name: new RegExp(`${name}$`) }));
const field = (view) => view.page.getByPlaceholder('Search');
/** The rooms offered, from top to bottom. */
const rooms = (view) =>
  view.page
    .locator('button[data-room-id]')
    .evaluateAll((all) =>
      all
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map((one) => one.dataset.roomId)
    );
const written = async (view) =>
  (await view.asked('room.setState'))
    .filter(({ type }) => type === 'm.space.child')
    .map(({ roomId, stateKey, content }) => ({ roomId, stateKey, content }));
const child = (stateKey) => ({ roomId: GUILD, stateKey, content: ADDED });
const closed = (view) => view.page.getByText('Add Existing').last().waitFor({ state: 'detached' });

await mainViewSuite((check) => {
  check('rooms are picked and added', { at }, async (view) => {
    const { page } = view;
    await open(view);
    const offered = await rooms(view);
    assert.ok(offered.includes('!trail:example.org'));
    assert.ok(offered.includes('!ada:example.org'), 'a direct chat too');
    assert.ok(!offered.includes('!looms:example.org'), 'not one that is in the space');
    assert.ok(!offered.includes('!crafts:example.org') && !offered.includes(GUILD), 'no space');
    await shot(view, 'existing');
    await item(view, 'Garden Club').click();
    await page.getByText('Apply when ready. (1 Selected)').waitFor();
    await item(view, 'Trail Notes').click();
    await page.getByText('Apply when ready. (2 Selected)').waitFor();
    assert.equal(await item(view, 'Trail Notes').getAttribute('aria-pressed'), 'true');
    await shot(view, 'existing-picked');
    await item(view, 'Trail Notes').click();
    await page.getByText('Apply when ready. (1 Selected)').waitFor();
    await choose(view, 'Reset');
    await page.getByText('Apply when ready.').waitFor({ state: 'detached' });
    await item(view, 'Trail Notes').click();
    await item(view, 'Garden Club').click();
    await view.world('hold', 'room.setState');
    await choose(view, 'Apply Changes');
    const apply = page.getByRole('button', { name: 'Apply Changes' });
    await eventually(() => apply.isDisabled(), true, 'while they are added');
    assert.equal(await item(view, 'Attic').isDisabled(), true);
    await shot(view, 'existing-adding');
    await view.world('release', 'room.setState');
    await closed(view);
    // In the order they were picked.
    const garden = (await written(view)).find(({ stateKey }) => stateKey.includes('garden'));
    assert.deepEqual(await written(view), [child('!trail:example.org'), child(garden.stateKey)]);
  });

  check('of several, the one that fails is told and tried again', { at }, async (view) => {
    const { page } = view;
    await open(view);
    await item(view, 'Garden Club').click();
    await item(view, 'Trail Notes').click();
    await item(view, 'Attic').click();
    await view.world('fail', 'room.setState', { message: 'The homeserver is away' });
    await choose(view, 'Apply Changes');
    await page.getByText('1 of 3 could not be added: Garden Club. Please try again.').waitFor();
    await shot(view, 'existing-failed');
    assert.deepEqual(
      await page
        .locator('button[data-room-id][aria-pressed="true"]')
        .evaluateAll((all) => all.map((one) => one.innerText.split('\n').at(-1))),
      ['Garden Club'],
      'only what failed is still picked'
    );
    assert.equal((await written(view)).length, 3, 'the others were added all the same');
    await view.world('hold', 'room.setState');
    await choose(view, 'Apply Changes');
    // What failed is told no more while it is tried again.
    await page.getByText('could not be added').waitFor({ state: 'detached' });
    await page.getByText('Apply when ready. (1 Selected)').waitFor();
    await view.world('release', 'room.setState');
    await closed(view);
    const all = await written(view);
    assert.equal(all.length, 4);
    assert.equal(all[3].stateKey, all[0].stateKey);
  });

  const two = { at, start: { secondAccount: true } };
  check('a failure after the box is closed is told with another account too', two, async (view) => {
    const { page } = view;
    await open(view);
    await item(view, 'Garden Club').click();
    await view.world('hold', 'room.setState');
    await view.world('fail', 'room.setState', { message: 'The homeserver is away' });
    await choose(view, 'Apply Changes');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await closed(view);
    const home = page.getByLabel('Wren Vale: Home');
    await page.getByTestId('account-home').and(home).click();
    await page.getByTestId('home-tab').and(home).waitFor();
    await view.world('release', 'room.setState');
    await page.getByText('Not added to Makers Guild: Garden Club.').last().waitFor();
    // Whose space it is.
    await page.getByText('@robin:example.org', { exact: true }).waitFor();
    await page
      .getByRole('status')
      .filter({ hasText: 'Not added to Makers Guild: Garden Club. @robin:example.org' })
      .waitFor();
    await shot(view, 'existing-told');
    await page.getByRole('button', { name: 'Retry' }).click();
    await eventually(async () => (await written(view)).length, 2);
    await page.getByText('Not added to').first().waitFor({ state: 'detached' });
    const by = await page.evaluate(() =>
      window.mockBackend
        .calls()
        .filter(({ method }) => method === 'room.setState')
        .map(({ account }) => account)
    );
    assert.deepEqual(by, ['@robin:example.org', '@robin:example.org']);
  });

  check('the same failure twice leaves one notice', { at }, async (view) => {
    const { page } = view;
    const told = page.getByText('Not added to Makers Guild: Garden Club.');
    const failsClosed = async () => {
      await item(view, 'Garden Club').click();
      await view.world('hold', 'room.setState');
      await view.world('fail', 'room.setState', { message: 'The homeserver is away' });
      await choose(view, 'Apply Changes');
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await closed(view);
    };
    await open(view);
    await failsClosed();
    await view.world('release', 'room.setState');
    await told.last().waitFor();
    await view.button('Add to Makers Guild').click();
    await page.getByRole('menuitem', { name: 'Existing room', exact: true }).click();
    await failsClosed();
    // It goes as soon as they are tried again.
    await told.first().waitFor({ state: 'detached' });
    await view.world('release', 'room.setState');
    await page.getByRole('button', { name: 'Retry' }).waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.getByRole('button', { name: 'Retry' }).count(), 1);
  });

  check('rooms are found by their names', { at }, async (view) => {
    const { page } = view;
    await open(view);
    await eventually(
      () => field(view).evaluate((one) => one === document.activeElement),
      true,
      'the field has the focus'
    );
    await item(view, 'Attic').click();
    await field(view).fill('trail');
    await eventually(() => rooms(view), ['!trail:example.org']);
    await page.getByText('Apply when ready. (1 Selected)').waitFor();
    await shot(view, 'existing-found');
    await field(view).fill('zebra');
    await page.getByText('No Match Found', { exact: true }).waitFor();
    await page.getByText('No match found for "zebra".').waitFor();
    await shot(view, 'existing-none-found');
    // Enter adds what is picked, also what the search leaves out.
    await field(view).press('Enter');
    await closed(view);
    assert.deepEqual(await written(view), [child('!attic:example.org')]);
    await page.waitForTimeout(50);
  });

  check('a room keeps the focus when others come', { at }, async (view) => {
    await open(view);
    await item(view, 'Trail Notes').focus();
    await view.world('addRoom', { roomId: '!aardvark:example.org', name: 'Aardvark' });
    await item(view, 'Aardvark').waitFor();
    assert.equal(
      await view.page.evaluate(() => document.activeElement?.getAttribute('data-room-id')),
      '!trail:example.org'
    );
  });

  check('spaces are offered by themselves', { at }, async (view) => {
    await open(view, 'Existing space');
    const offered = await rooms(view);
    assert.ok(!offered.includes(GUILD), 'not into itself');
    assert.ok(!offered.includes('!trail:example.org'), 'no room');
    await shot(view, 'existing-spaces');
  });

  check('on a phone it is a page that Back closes', { at, phone: true }, async (view) => {
    const { page } = view;
    await view.message('See you at the pier').waitFor();
    await page.goto(page.url().replace(/#.*/, `#/${GUILD}/lobby`));
    await view.button('Add to Makers Guild').click();
    await page.getByRole('menuitem', { name: 'Existing room', exact: true }).click();
    await item(view, 'Trail Notes').click();
    await shot(view, 'existing-phone');
    await page.goBack();
    await closed(view);
    assert.deepEqual(await written(view), []);
  });

  if (shots) {
    check('pictures in the dark', { at, screen: { colorScheme: 'dark' } }, async (view) => {
      await open(view);
      await item(view, 'Trail Notes').click();
      await shot(view, 'existing-dark');
    });
  }
});
