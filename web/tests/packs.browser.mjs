// Drives the management of emoji and sticker packs in the real app against
// a real homeserver: the packs of a room in the room's settings, and the
// personal pack and the packs enabled everywhere in the app's settings. It
// needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };
const ROOM_PACK = 'im.ponies.room_emotes';

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);

  // A room that has a pack with one picture in it.
  await me.setAccountData('m.direct', {});
  const studio = await me.createRoom({ name: 'Studio', preset: 'public_chat' });
  const picture = await me.upload(png(64, [200, 90, 40]));
  await me.setState(studio, ROOM_PACK, 'cats', {
    pack: { display_name: 'Cats' },
    images: { cat: { url: picture, info: { w: 64, h: 64, mimetype: 'image/png' } } },
  });
  const packsOf = async () =>
    (await me.get(`/rooms/${encodeURIComponent(studio)}/state`))
      .filter((event) => event.type === ROOM_PACK)
      .map((event) => ({ key: event.state_key, name: event.content?.pack?.display_name }));

  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // The room's settings list the room's packs.
  await page
    .locator(`[data-room-id="${studio}"]`)
    .getByText('Studio', { exact: true })
    .click(PATIENCE);
  await page.getByTestId('room-title').getByText('Studio', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Room Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Emojis & Stickers', exact: true }).click();
  await page.getByText('Cats', { exact: true }).waitFor(PATIENCE);

  // A new pack is made there, and reaches the homeserver.
  await page.locator('input[name="nameInput"]').fill('Dogs');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByText('Dogs', { exact: true }).waitFor(PATIENCE);
  await eventually(async () => (await packsOf()).some((pack) => pack.name === 'Dogs'));

  // A pack named `sync` has the state key `sync`. It is read from the
  // homeserver before it is edited or deleted, and that read is no classic
  // sync: both work.
  const packButton = (name, button) =>
    page
      .getByText(name, { exact: true })
      .locator(`xpath=ancestor::*[.//button[normalize-space()="${button}"]][1]`)
      .getByRole('button', { name: button, exact: true });
  await page.locator('input[name="nameInput"]').fill('sync');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByText('sync', { exact: true }).waitFor(PATIENCE);
  await eventually(async () =>
    (await packsOf()).some((pack) => pack.key === 'sync' && pack.name === 'sync')
  );
  await packButton('sync', 'View').click();
  await page.getByText('Images Usage', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('input[name="nameInput"]').fill('Synced');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Apply Changes', exact: true }).click();
  await eventually(
    async () => (await packsOf()).some((pack) => pack.key === 'sync' && pack.name === 'Synced'),
    PATIENCE
  );
  await page.getByRole('button', { name: 'Emojis & Stickers', exact: true }).last().click();
  await page.getByText('Synced', { exact: true }).waitFor(PATIENCE);
  await packButton('Synced', 'Delete…').click();
  await page.getByRole('button', { name: 'Delete packs', exact: true }).click();
  await eventually(
    async () => (await packsOf()).some((pack) => pack.key === 'sync' && pack.name === undefined),
    PATIENCE
  );
  await page.getByText('Synced', { exact: true }).waitFor({ state: 'detached', ...PATIENCE });

  // A pack opens with its pictures, each under its shortcode.
  await page
    .getByText('Cats', { exact: true })
    .locator('xpath=ancestor::*[.//button[normalize-space()="View"]][1]')
    .getByRole('button', { name: 'View', exact: true })
    .click();
  await page.getByText('Images Usage', { exact: true }).waitFor(PATIENCE);
  await page.locator('img[alt="cat"]').first().waitFor(PATIENCE);
  await page.getByText('cat', { exact: true }).first().waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // What the pack holds is offered in the room's composer.
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type(':ca', { delay: 60 });
  await page.getByText(':cat:', { exact: true }).first().waitFor(PATIENCE);
  // One suggestion: the pack is not counted twice.
  assert.equal(await page.locator('img[alt="cat"]').count(), 1);
  await page.keyboard.press('Escape');

  // The app's settings have the personal pack, and the packs of rooms can be
  // enabled everywhere: the choice lands in the account's data.
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Emojis & Stickers', exact: true }).click();
  await page.getByText('Personal Pack', { exact: true }).waitFor(PATIENCE);
  await page.getByText('Favorite Packs', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByText('Room Packs', { exact: true }).waitFor(PATIENCE);
  await page.getByText('Studio', { exact: true }).last().waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Select All', exact: true }).click();
  await page.getByText('Save', { exact: true }).click();
  await page.getByRole('button', { name: 'Apply Changes', exact: true }).click();
  await eventually(async () => {
    const enabled = await me.getAccountData('im.ponies.emote_rooms').catch(() => undefined);
    const keys = Object.keys(enabled?.rooms?.[studio] ?? {});
    return keys.includes('cats') && keys.includes('Dogs');
  }, PATIENCE).catch(async () => {
    const enabled = await me.getAccountData('im.ponies.emote_rooms').catch(() => undefined);
    throw new Error(`the favorite packs never arrived: ${JSON.stringify(enabled)}`);
  });

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      room: true,
      create: true,
      composer: true,
      favorites: true,
    })
  );
} finally {
  await browser.close();
}
