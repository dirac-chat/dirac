// Drives the settings of a room and of a space in the real app against a
// real homeserver: name and topic, who may join, who sees the history,
// encryption, a local address, a permission, the way back from an upgraded
// room to the old one, and the name of a space. It needs what the `app`
// suite needs.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';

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

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const workshop = await me.createRoom({ name: 'Workshop', preset: 'private_chat' });
  const guild = await me.createRoom({
    name: 'Guild',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    // Before version 12, where a creator may always upgrade: the refused
    // upgrade below takes that right away.
    room_version: '10',
  });
  const state = (roomId, type) =>
    me.get(`/rooms/${encodeURIComponent(roomId)}/state/${type}/`).catch(() => ({}));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tile = (title) => page.getByText(title, { exact: true }).locator('xpath=../..');

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await button('Login').click();
  await page.locator(`[data-room-id="${workshop}"]`).getByText('Workshop').click(PATIENCE);
  await page.getByTestId('room-title').getByText('Workshop').waitFor(PATIENCE);

  // The room's menu opens its settings.
  await button('More options').click();
  await button('Room Settings').click();
  await page.getByText('Room Access', { exact: true }).waitFor(PATIENCE);

  await page.getByText('Members', { exact: true }).click();
  const members = page.locator('#portalContainer').getByTestId('members-drawer');
  await members.locator(`[data-user-id="${me.userId}"]`).waitFor(PATIENCE);
  await button('General').click();

  // Name and topic are changed together, and the room shows them at once.
  await button('Edit').click();
  await page.locator('input[name="nameInput"]').fill('Machine shop');
  await page.locator('textarea[name="topicTextArea"]').fill('Mind the lathe');
  await button('Save').click();
  await eventually(async () => (await state(workshop, 'm.room.name')).name === 'Machine shop');
  await eventually(
    async () => (await state(workshop, 'm.room.topic')).topic === 'Mind the lathe',
    PATIENCE
  );
  await page.getByTestId('room-title').getByText('Machine shop').waitFor(PATIENCE);

  // Who may join.
  await tile('Room Access').getByRole('button', { name: 'Invite Only' }).click();
  await button('Public').click();
  await eventually(
    async () => (await state(workshop, 'm.room.join_rules')).join_rule === 'public',
    PATIENCE
  );

  // Who sees what was written before they came.
  await tile('Message History Visibility').getByRole('button').click();
  await button('After Join').click();
  await eventually(
    async () =>
      (await state(workshop, 'm.room.history_visibility')).history_visibility === 'joined',
    PATIENCE
  );

  // Encryption is turned on after a warning, for good.
  await tile('Room Encryption').getByRole('button', { name: 'Enable' }).click();
  await button('Enable E2E Encryption').click();
  await eventually(
    async () => (await state(workshop, 'm.room.encryption')).algorithm === 'm.megolm.v1.aes-sha2',
    PATIENCE
  );
  await tile('Room Encryption').getByText('Enabled').waitFor(PATIENCE);

  // A local address is added and listed.
  const alias = `machine-shop-${Date.now()}`;
  await tile('Local Addresses').getByRole('button', { name: 'Expand' }).click();
  await page.locator('input[name="aliasInput"]').fill(alias);
  await page.locator('input[name="aliasInput"]').press('Enter');
  await page
    .getByText(new RegExp(`^#${alias}:`))
    .first()
    .waitFor(PATIENCE);
  await eventually(async () => {
    const { aliases } = await me.get(`/rooms/${encodeURIComponent(workshop)}/aliases`);
    return aliases.some((address) => address.startsWith(`#${alias}:`));
  }, PATIENCE);

  // A permission is raised: banning takes an admin.
  await button('Permissions').click();
  const ban = tile('Ban');
  await ban.waitFor(PATIENCE);
  await ban.getByRole('button').click();
  // The level is picked from a menu that lists each with its number.
  await page.getByRole('button', { name: /^Admin\s*100$/ }).click();
  await button('Apply Changes').click();
  await eventually(
    async () => (await state(workshop, 'm.room.power_levels')).ban === 100,
    PATIENCE
  );

  // A room that replaces another links back to it, and the old room opens
  // at the event the new one names, both from the start of the new room and
  // from its settings. The test homeservers no longer name that event when
  // they upgrade a room, but rooms upgraded by older ones do: the new room
  // is made here with such a creation event.
  await page.keyboard.press('Escape');
  const forge = await me.createRoom({ name: 'Forge', preset: 'private_chat' });
  const lastCall = await me.send(forge, 'last call before the move');
  for (let n = 1; n <= 145; n += 1) await me.send(forge, `stragglers ${n}`);
  const newForge = await me.createRoom({
    name: 'Forge, continued',
    preset: 'private_chat',
    creation_content: { predecessor: { room_id: forge, event_id: lastCall } },
  });
  const timeline = page.getByTestId('timeline');
  const oldRow = timeline.locator(`[data-message-id="${lastCall}"]`);
  const oldRowInView = () =>
    oldRow.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const view = element.closest('[data-testid="timeline"]')?.getBoundingClientRect();
      return !!view && box.bottom > view.top && box.top < view.bottom;
    });
  const openedOld = async () => {
    await page.getByTestId('room-title').getByText('Forge', { exact: true }).waitFor(PATIENCE);
    await eventually(async () => page.url().includes(encodeURIComponent(lastCall)), PATIENCE);
    await oldRow.waitFor(PATIENCE);
    await eventually(oldRowInView, PATIENCE);
  };
  await page.goto(`${base}/#/home/${encodeURIComponent(newForge)}/`);
  // The requested event is outside the first page. Make its row mount
  // before the timeline has a usable viewport, then let layout finish.
  const collapsed = await page.addStyleTag({
    content: `[data-testid="timeline"]:has([data-message-id="${lastCall}"]) {
      max-height: 0 !important;
    }`,
  });
  await button('Open Old Room').click(PATIENCE);
  await oldRow.waitFor({ state: 'attached', ...PATIENCE });
  assert.equal(await timeline.evaluate((scroll) => scroll.getBoundingClientRect().height), 0);
  // Simulate scroll restoration to the newest messages while the named
  // row is mounted but the timeline is still laid out at zero height.
  await timeline.evaluate((scroll) => {
    scroll.scrollTo(0, scroll.scrollHeight);
    scroll.dispatchEvent(new Event('scroll'));
  });
  await collapsed.evaluate((style) => style.remove());
  await openedOld();

  // Going Back and Forward revisits a loaded event in the same room.
  const plainForge = `${base}/#/home/${encodeURIComponent(forge)}/`;
  await page.goto(plainForge);
  const lastStraggler = timeline.getByText('stragglers 145', { exact: true });
  await lastStraggler.waitFor(PATIENCE);
  const loadedRow = timeline.getByText('stragglers 112', { exact: true });
  const loadedEvent = await loadedRow
    .locator('xpath=ancestor::*[@data-message-id][1]')
    .getAttribute('data-message-id', PATIENCE);
  assert.ok(loadedEvent);
  const loadedLink = `${plainForge}${encodeURIComponent(loadedEvent)}/`;
  const inViewport = () =>
    loadedRow.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const view = element.closest('[data-testid="timeline"]')?.getBoundingClientRect();
      return !!view && box.bottom > view.top && box.top < view.bottom;
    });
  await page.goto(loadedLink);
  await eventually(inViewport, PATIENCE);
  await page.goBack();
  await page.waitForURL(plainForge, PATIENCE);
  await timeline.evaluate((scroll) => scroll.scrollTo(0, scroll.scrollHeight));
  await eventually(async () => !(await inViewport()), PATIENCE);
  await page.goForward();
  await page.waitForURL(loadedLink, PATIENCE);
  await eventually(inViewport, PATIENCE);

  // The General page's own Back returns to the mobile menu. Opening an
  // old room from General closes the whole settings surface.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${base}/#/home/${encodeURIComponent(newForge)}/`);
  await page.getByTestId('room-title').getByText('Forge, continued').waitFor(PATIENCE);
  await button('More options').click();
  await button('Room Settings').click();
  await button('General').click(PATIENCE);
  await button('Old Room').click(PATIENCE);
  await openedOld();
  await page.getByText('Room Access', { exact: true }).waitFor({ state: 'hidden', ...PATIENCE });
  await button('General').waitFor({ state: 'hidden', ...PATIENCE });
  await page.goBack();
  await page.getByTestId('room-title').getByText('Forge, continued').waitFor(PATIENCE);
  await button('General').waitFor({ state: 'hidden', ...PATIENCE });
  await page.setViewportSize({ width: 1280, height: 900 });

  // A space has settings of its own, opened from its menu.
  await page.goto(`${base}/#/${encodeURIComponent(guild)}/`);
  await page.getByText('Guild', { exact: true }).first().waitFor(PATIENCE);
  await button('Space options').click();
  await button('Space Settings').click();
  await page.getByText('Space Access', { exact: true }).waitFor(PATIENCE);
  await page.getByText('Members', { exact: true }).click();
  await members.locator(`[data-user-id="${me.userId}"]`).waitFor(PATIENCE);
  await button('General').click();
  await button('Edit').click();
  await page.locator('input[name="nameInput"]').fill('Guildhall');
  await button('Save').click();
  await eventually(async () => (await state(guild, 'm.room.name')).name === 'Guildhall', PATIENCE);

  // An upgrade the homeserver refuses leaves the dialog open with its
  // answer, as it did before. Here the user gives up the right to upgrade
  // after the dialog opened.
  await button('Upgrade').click();
  await page.getByText('Space Upgrade', { exact: true }).waitFor(PATIENCE);
  const levels = await state(guild, 'm.room.power_levels');
  await me.put(`/rooms/${encodeURIComponent(guild)}/state/m.room.power_levels/`, {
    ...levels,
    users: { ...levels.users, [me.userId]: 50 },
  });
  const upgradeSpace = button('Upgrade Space');
  await upgradeSpace.click();
  await page.getByRole('alert').waitFor(PATIENCE);
  assert.ok(!(await upgradeSpace.isDisabled()));
  assert.ok(await page.getByText('Space Upgrade', { exact: true }).isVisible());
  assert.equal((await state(guild, 'm.room.tombstone')).replacement_room, undefined);
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
  await keepLinkPreviewsOff(page);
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
    console.error(['CONSOLE', ...lines.map((line) => line.slice(0, 300))].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      room: true,
      permissions: true,
      upgrade: true,
      space: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
