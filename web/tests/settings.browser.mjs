// Drives the settings of the real app against a real homeserver: a setting
// that is kept on the device, the account's name and picture, blocked users,
// the About page with Clear Cache & Reload, and logging out. It needs what the `app` suite needs; see
// the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const profile = () => me.get(`/profile/${encodeURIComponent(me.userId)}`);
  const menu = (name) => page.getByRole('button', { name, exact: true });
  const tile = (title) => page.getByText(title, { exact: true }).locator('xpath=../..');

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // The account at the bottom of the sidebar opens the settings.
  const accountTab = page.getByTestId('account-tab');
  await accountTab.waitFor(PATIENCE);
  await accountTab.click();

  // A setting is kept on the device: it holds after a reload.
  const hour24 = tile('24-Hour Time Format').getByRole('switch');
  await hour24.waitFor(PATIENCE);
  assert.equal(await hour24.getAttribute('aria-checked'), 'false');
  await hour24.click();
  assert.equal(await hour24.getAttribute('aria-checked'), 'true');

  // The account's name changes for everyone.
  await menu('Account').click();
  await page.getByText(me.userId, { exact: true }).waitFor(PATIENCE);
  const nameInput = page.locator('input[name="displayNameInput"]');
  await nameInput.fill('Captain Example');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await eventually(async () => (await profile()).displayname === 'Captain Example');

  // So does its picture: it is uploaded, set, and shown on the account tab.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: 'face.png',
    mimeType: 'image/png',
    buffer: png(64, [200, 80, 40]),
  });
  const avatarUrl = await eventually(async () => (await profile()).avatar_url, PATIENCE);
  assert.match(avatarUrl, /^mxc:\/\//);
  await eventually(
    () =>
      accountTab
        .locator('img')
        .evaluate((img) => img.complete && img.naturalWidth > 0)
        .catch(() => false),
    PATIENCE
  );

  // And it can be removed again.
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).last().click();
  await eventually(async () => !(await profile()).avatar_url, PATIENCE);

  // A user is blocked and unblocked; the homeserver holds the list.
  const ignored = async () =>
    Object.keys(
      (await me.getAccountData('m.ignored_user_list').catch(() => ({}))).ignored_users ?? {}
    );
  await page.locator('input[name="userIdInput"]').fill(friend.userId);
  await page.getByRole('button', { name: 'Block', exact: true }).click();
  await eventually(async () => (await ignored()).includes(friend.userId), PATIENCE);
  await page.getByRole('button', { name: friend.userId }).click();
  await eventually(async () => !(await ignored()).includes(friend.userId), PATIENCE);

  // The About page says what the app is built on.
  await menu('About').click();
  await page.getByRole('link', { name: 'Cinny', exact: true }).waitFor(PATIENCE);
  await page.getByRole('link', { name: 'matrix-rust-sdk', exact: true }).waitFor();

  // After a reload the name and the device's setting are still there.
  await page.reload();
  await accountTab.waitFor(PATIENCE);
  await accountTab.click();
  await hour24.waitFor(PATIENCE);
  assert.equal(await hour24.getAttribute('aria-checked'), 'true');
  await menu('Account').click();
  await eventually(async () => (await nameInput.inputValue()) === 'Captain Example', PATIENCE);

  // A name and a picture set on another device show here without a reload:
  // the homeserver tells the account's rooms, and the app asks it again.
  await me.createRoom({ name: 'Quarterdeck' });
  await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, {
    displayname: 'Captain Elsewhere',
  });
  await eventually(async () => (await nameInput.inputValue()) === 'Captain Elsewhere', PATIENCE);
  // The picture was removed above, so a picture on the tab is the new one.
  assert.equal(await accountTab.locator('img').count(), 0);
  await me.setAvatar(await me.upload(png(64, [40, 160, 80])));
  await eventually(
    () =>
      accountTab
        .locator('img')
        .evaluate((img) => img.complete && img.naturalWidth > 0)
        .catch(() => false),
    PATIENCE
  );

  // Clear Cache & Reload on the About page: the page reloads on the same
  // device, synced again from nothing, and what the account wrote in an
  // encrypted room before is still readable with the keys the device kept.
  const strongroom = await me.createRoom({
    name: 'Strongroom',
    initial_state: [
      {
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      },
    ],
  });
  const roomRow = page.locator(`[data-room-id="${strongroom}"]`);
  const timeline = page.getByTestId('timeline');
  const sentence = 'kept under lock and key';
  await page.keyboard.press('Escape');
  await roomRow.getByText('Strongroom').click(PATIENCE);
  // The first encrypted room open on the device asks about link previews.
  await page.getByRole('button', { name: 'Keep off', exact: true }).click(PATIENCE);
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type(sentence);
  await page.keyboard.press('Enter');
  await timeline.getByText(sentence).waitFor(PATIENCE);
  const devices = async () => (await me.get('/devices')).devices.map((d) => d.device_id).sort();
  const devicesBefore = await eventually(async () => {
    const list = await devices();
    return list.length >= 2 ? list : undefined;
  }, PATIENCE);
  await accountTab.click();
  await menu('About').click();
  const reloaded = page.waitForEvent('load', PATIENCE);
  await tile('Clear Cache & Reload').getByRole('button', { name: 'Clear Cache' }).click();
  await reloaded;
  await roomRow.getByText('Strongroom').click(PATIENCE);
  await timeline.getByText(sentence).waitFor(PATIENCE);
  assert.deepEqual(await devices(), devicesBefore, 'the devices after the clear');
  assert.equal(await hour24.count(), 0);
  await accountTab.click();
  await hour24.waitFor(PATIENCE);
  assert.equal(await hour24.getAttribute('aria-checked'), 'true', 'a setting after the clear');

  // An account in no room hears of a name set on another device when its
  // Account settings open, as before: the page asks the homeserver, which
  // tells no room of it.
  const { joined_rooms: joined } = await me.get('/joined_rooms');
  await Promise.all(
    joined.map((roomId) => me.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {}))
  );
  await eventually(async () => (await me.get('/joined_rooms')).joined_rooms.length === 0, PATIENCE);
  await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, {
    displayname: 'Captain Nowhere',
  });
  await menu('About').click();
  await menu('Account').click();
  await eventually(async () => (await nameInput.inputValue()) === 'Captain Nowhere', PATIENCE);

  // Logging out asks first, and returns to the login page.
  await menu('Logout').click();
  const dialog = page.getByTestId('logout-dialog');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  await menu('Logout').click();
  await dialog.getByRole('button', { name: 'Logout', exact: true }).click();
  await page.waitForURL(/#\/login\//, PATIENCE);

  assert.deepEqual(errors, []);
};

try {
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
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({ browser: browserName, local: true, profile: true, block: true, logout: true })
  );
  await context.close();
} finally {
  await browser.close();
}
