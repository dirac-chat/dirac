// Drives what the app does about people and rooms beyond the member list:
// the notice of a room that was replaced, with the text its upgrade left,
// and blocking a user, whose messages then leave the open room. It needs
// what the `app` suite needs, and two accounts.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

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

  // A room that was replaced, with the text its upgrade left behind.
  const oldHall = await me.createRoom({ name: 'Old hall', preset: 'private_chat' });
  const newHall = await me.createRoom({ name: 'New hall', preset: 'private_chat' });
  await me.send(oldHall, 'last words in the old hall');
  await me.setState(oldHall, 'm.room.tombstone', '', {
    body: 'We moved next door.',
    replacement_room: newHall,
  });

  // A room where the friend has something to say.
  const yard = await me.createRoom({
    name: 'Yard',
    preset: 'private_chat',
    invite: [friend.userId],
  });
  await friend.join(yard);
  await friend.send(yard, 'noise from over the fence');

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  const timeline = page.getByTestId('timeline');

  // The replaced room says so in the upgrade's own words, and leads on.
  await page.locator(`[data-room-id="${oldHall}"]`).getByText('Old hall').click(PATIENCE);
  await timeline.getByText('last words in the old hall').waitFor(PATIENCE);
  await page.getByText('We moved next door.', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Open New Room' }).click(PATIENCE);
  await page.getByTestId('room-title').getByText('New hall').waitFor(PATIENCE);

  // A blocked user's messages leave the room that is open.
  await page.locator(`[data-room-id="${yard}"]`).getByText('Yard').click(PATIENCE);
  const noise = timeline.getByText('noise from over the fence');
  await noise.waitFor(PATIENCE);
  await timeline
    .locator(`button[data-user-id="${friend.userId}"]`)
    .filter({ has: page.locator('svg, img') })
    .first()
    .click();
  const profile = page.getByTestId('user-profile');
  await profile.waitFor(PATIENCE);
  await profile.getByRole('button', { name: 'User options' }).click();
  await page.getByRole('button', { name: 'Block User' }).click();
  await eventually(async () => {
    const list = await me.getAccountData('m.ignored_user_list').catch(() => ({}));
    return !!list.ignored_users?.[friend.userId];
  }, PATIENCE);
  await profile.getByText('Blocked User').waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await noise.waitFor({ state: 'detached', ...PATIENCE });

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  console.log(JSON.stringify({ browser: browserName, tombstone: true, block: true }));
  await context.close();
} finally {
  await browser.close();
}
