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
  // Stored settings that cannot be read do not stop the start, which leaves
  // them as they are.
  const damaged = '{"useSystemTheme":false,"themeId":';
  await page.evaluate((text) => localStorage.setItem('settings', text), damaged);
  await page.reload();
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  assert.equal(await page.evaluate(() => localStorage.getItem('settings')), damaged);
  // Settings stored by a build that still offered the retired display
  // choices, with the Bubble layout: they are ignored, not shown, and dropped
  // from what is written back.
  const retired = [
    'twitterEmoji',
    'roundAvatars',
    'followingConversationAvatarStack',
    'legacyUsernameColor',
  ];
  await page.evaluate(() =>
    localStorage.setItem(
      'settings',
      JSON.stringify({
        twitterEmoji: false,
        roundAvatars: true,
        followingConversationAvatarStack: false,
        legacyUsernameColor: true,
        messageLayout: 2,
        hour24Clock: false,
      })
    )
  );
  await page.reload();
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // The gear at the bottom of the sidebar opens the settings.
  const accountTab = page.getByTestId('account-tab');
  await accountTab.waitFor(PATIENCE);
  await accountTab.click();

  // A setting is kept on the device: it holds after a reload.
  const hour24 = tile('24-Hour Time Format').getByRole('switch');
  await hour24.waitFor(PATIENCE);
  assert.equal(await hour24.getAttribute('aria-checked'), 'false');
  await hour24.click();
  assert.equal(await hour24.getAttribute('aria-checked'), 'true');
  for (const gone of ['Twitter Emoji', 'Round Avatars']) {
    assert.equal(await page.getByText(gone, { exact: true }).count(), 0, gone);
  }
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('settings') ?? '{}'));
  assert.equal(stored.hour24Clock, true);
  retired.forEach((key) => assert.equal(key in stored, false, `${key} was written back`));
  assert.equal(stored.messageLayout, 0, 'a stored Bubble layout is read as Modern');
  await menu('Messages').click();
  await tile('Message Layout').getByText('Modern', { exact: true }).waitFor(PATIENCE);
  for (const gone of ['Avatar Following Indicator', 'Legacy Username Color']) {
    assert.equal(await page.getByText(gone, { exact: true }).count(), 0, gone);
  }
  await menu('General').click();
  await hour24.waitFor(PATIENCE);

  // The account's name changes for everyone.
  await menu('Account').click();
  await page.getByText(me.userId, { exact: true }).waitFor(PATIENCE);
  const nameInput = page.locator('input[name="displayNameInput"]');
  await nameInput.fill('Captain Example');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await eventually(async () => (await profile()).displayname === 'Captain Example');

  // So does its picture: it is uploaded, set, and shown on the account's Home tile.
  const accountAvatar = page.getByTestId('home-tab').locator('img');
  const avatarLoaded = () =>
    accountAvatar.evaluate((img) => img.complete && img.naturalWidth > 0).catch(() => false);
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
  await eventually(avatarLoaded, PATIENCE);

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

  // The About page includes the web client's license and credits.
  await menu('About').click();
  await page.getByRole('link', { name: 'Cinny', exact: true }).waitFor(PATIENCE);
  await page.getByRole('link', { name: 'AGPL-3.0-only', exact: true }).waitFor(PATIENCE);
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
  // The picture was removed above, so a picture on the tile is the new one.
  assert.equal(await accountAvatar.count(), 0);
  await me.setAvatar(await me.upload(png(64, [40, 160, 80])));
  await eventually(avatarLoaded, PATIENCE);

  // Clear Cache & Reload on the About page: the account syncs again from
  // nothing on the same device, and what it wrote in an encrypted room
  // before is still readable with the keys the device kept. The page is not
  // reloaded: a draft, a file staged in the composer and another tab's draft
  // stay. A clear refused (the homeserver cannot be reached) says why and
  // clears nothing.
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
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const sentence = 'kept under lock and key';
  await page.keyboard.press('Escape');
  await roomRow.getByText('Strongroom').click(PATIENCE);
  // The first encrypted room open on the device asks about link previews.
  await page.getByRole('button', { name: 'Keep off', exact: true }).click(PATIENCE);
  await composer.click();
  await page.keyboard.type(sentence);
  await page.keyboard.press('Enter');
  await timeline.getByText(sentence).waitFor(PATIENCE);
  // A draft and a staged file, not sent.
  const draft = 'half a thought, not sent';
  await composer.click();
  await page.keyboard.type(draft);
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach' }).click();
  await (
    await fileChooser
  ).setFiles({ name: 'notes-kept.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') });
  const board = page.getByTestId('upload-board');
  await board.getByText('notes-kept.txt').waitFor(PATIENCE);
  // Another tab of the account, with a draft of its own in the same room.
  const other = await page.context().newPage();
  other.on('pageerror', (error) => errors.push(`other tab: ${error.message}`));
  await other.goto(page.url());
  const otherComposer = other.locator('[data-editable-name="RoomInput"]');
  await otherComposer.waitFor(PATIENCE);
  // Asked once per device; a tab that asks again is answered the same.
  await other
    .getByRole('button', { name: 'Keep off', exact: true })
    .click({ timeout: 3_000 })
    .catch(() => undefined);
  await otherComposer.click(PATIENCE);
  const otherDraft = 'the other tab was writing';
  await other.keyboard.type(otherDraft);
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  other.on('load', () => {
    loads += 1;
  });
  // A clear the homeserver cannot be asked about (on a device of its own,
  // whose backend runs in a worker of its page, where requests can be
  // stopped) says why, clears nothing and reloads nothing: its draft stays.
  {
    const isolated = await browser.newContext();
    await isolated.addInitScript(() => {
      delete window.SharedWorker;
    });
    await isolated.route('**/config.json', (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [homeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
    );
    const lone = await isolated.newPage();
    lone.on('pageerror', (error) => errors.push(`isolated: ${error.message}`));
    await lone.goto(loginUrl);
    await lone.locator('input[name="usernameInput"]').fill(accounts[0].user);
    await lone.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await lone.getByRole('button', { name: 'Login', exact: true }).click();
    await lone.locator(`[data-room-id="${strongroom}"]`).getByText('Strongroom').click(PATIENCE);
    await lone
      .getByRole('button', { name: 'Keep off', exact: true })
      .click({ timeout: 10_000 })
      .catch(() => undefined);
    const loneComposer = lone.locator('[data-editable-name="RoomInput"]');
    await loneComposer.click(PATIENCE);
    await lone.keyboard.type('written on the lone device');
    let loneLoads = 0;
    lone.on('load', () => {
      loneLoads += 1;
    });
    await lone.getByTestId('account-tab').click();
    await lone.getByRole('button', { name: 'About', exact: true }).click(PATIENCE);
    await isolated.route(
      (url) => url.pathname.endsWith('/account/whoami'),
      (route) => route.abort('internetdisconnected')
    );
    await lone
      .getByText('Clear Cache & Reload', { exact: true })
      .locator('xpath=../..')
      .getByRole('button', { name: 'Clear Cache' })
      .click();
    const refusal = lone.getByTestId('clear-cache-error');
    await refusal.waitFor(PATIENCE);
    assert.match(await refusal.innerText(), /cannot be reached: nothing was cleared/);
    await lone.keyboard.press('Escape');
    assert.ok(
      (await loneComposer.innerText()).includes('written on the lone device'),
      'the draft after a refused clear'
    );
    assert.equal(loneLoads, 0, 'the page reloaded after a refused clear');

    // Keep the email switch mounted while writing and checking the new value.
    // The dedicated backend worker lets the suite hold both responses without
    // writing a real email address or pusher to the account.
    let writeSeen = false;
    let refreshSeen = false;
    let enabled = false;
    const holdResponse = () => {
      let release = () => {};
      const wait = new Promise((resolve) => {
        release = () => resolve(undefined);
      });
      return { wait, release };
    };
    const write = holdResponse();
    const refresh = holdResponse();
    const headers = { 'access-control-allow-origin': '*' };
    await isolated.route('**/account/3pid', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            headers,
            json: { threepids: [{ medium: 'email', address: 'test@example.org' }] },
          })
        : route.fallback()
    );
    await isolated.route('**/pushers', async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      if (enabled) {
        refreshSeen = true;
        await refresh.wait;
      }
      await route.fulfill({
        headers,
        json: { pushers: enabled ? [{ app_id: 'm.email', pushkey: 'test@example.org' }] : [] },
      });
    });
    await isolated.route('**/pushers/set', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      if (enabled) {
        await route.fulfill({
          headers,
          status: 403,
          json: { errcode: 'M_FORBIDDEN', error: 'The pusher change was refused' },
        });
        return;
      }
      writeSeen = true;
      await write.wait;
      enabled = true;
      await route.fulfill({ headers, json: {} });
    });
    await lone.getByTestId('account-tab').click();
    await lone.getByRole('button', { name: 'Notifications', exact: true }).click(PATIENCE);
    const email = lone.getByText('Email Notification', { exact: true }).locator('xpath=../..');
    const emailSwitch = email.getByRole('switch');
    await emailSwitch.click(PATIENCE);
    await eventually(() => writeSeen, PATIENCE);
    assert.ok(await emailSwitch.isDisabled(), 'the switch remains present during the write');
    assert.equal(await emailSwitch.getAttribute('aria-checked'), 'false');
    write.release();
    await eventually(() => refreshSeen, PATIENCE);
    assert.ok(await emailSwitch.isDisabled(), 'the switch remains present during the refresh');
    assert.equal(await emailSwitch.getAttribute('aria-checked'), 'false');
    refresh.release();
    await eventually(async () => (await emailSwitch.getAttribute('aria-checked')) === 'true');
    await emailSwitch.click(PATIENCE);
    await email.getByText('Could not update email notifications.').waitFor(PATIENCE);
    assert.equal(await emailSwitch.getAttribute('aria-checked'), 'true');
    await isolated.close();
  }
  const devices = async () => (await me.get('/devices')).devices.map((d) => d.device_id).sort();
  const devicesBefore = await eventually(async () => {
    const list = await devices();
    return list.length >= 2 ? list : undefined;
  }, PATIENCE);
  await accountTab.click();
  await menu('About').click();
  const clearButton = tile('Clear Cache & Reload').getByRole('button', { name: 'Clear Cache' });
  await clearButton.click();
  // Back where it was, settings closed, once the account runs again.
  await page.getByTestId('client-restarting').waitFor({ state: 'detached', ...PATIENCE });
  await clearButton.waitFor({ state: 'detached', ...PATIENCE });
  await timeline.getByText(sentence).waitFor(PATIENCE);
  assert.ok((await composer.innerText()).includes(draft), 'the draft after the clear');
  await board.getByText('notes-kept.txt').waitFor(PATIENCE);
  await other.getByTestId('client-restarting').waitFor({ state: 'detached', ...PATIENCE });
  assert.ok((await otherComposer.innerText()).includes(otherDraft), "the other tab's draft");
  assert.equal(loads, 0, 'a page reloaded');
  await other.close();
  assert.deepEqual(await devices(), devicesBefore, 'the devices after the clear');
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
