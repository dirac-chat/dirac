// Drives the ways into a room in the real app against a real homeserver:
// creating rooms, spaces and direct chats, joining by address, and invites.
// Like the `app` suite it needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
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
  const stranger = await device(homeserver, accounts[2]);
  const title = page.getByTestId('room-title');
  const row = (roomId) => page.locator(`[data-room-id="${roomId}"]`);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  // An account without rooms is offered to make one. The new room opens and
  // is listed.
  await page.getByText('You do not have any rooms yet.').waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Create Room' }).click();
  await page.locator('input[name="nameInput"]').fill('Workshop');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await title.getByText('Workshop', { exact: true }).waitFor(PATIENCE);
  await page.locator('[data-room-id]').getByText('Workshop', { exact: true }).waitFor(PATIENCE);

  // A public room is joined by its address: the address shows what the room
  // is before anything is joined.
  const alias = `open-house-${Date.now()}`;
  const openHouse = await friend.createRoom({
    name: 'Open house',
    topic: 'Come in',
    preset: 'public_chat',
    room_alias_name: alias,
  });
  await friend.send(openHouse, 'welcome');
  await page.getByRole('button', { name: 'Join with Address' }).click();
  await page.locator('input[name="addressInput"]').fill(`#${alias}:${friend.server}`);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('heading', { name: 'Open house' }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await title.getByText('Open house', { exact: true }).waitFor(PATIENCE);
  await page.getByTestId('timeline').getByText('welcome').waitFor(PATIENCE);
  await row(openHouse).waitFor(PATIENCE);

  // An invite from someone the account shares a room with is announced on
  // the inbox tab and listed first; accepting it opens the room.
  const invitation = await friend.createRoom({ name: 'Planning', preset: 'private_chat' });
  await friend.invite(invitation, me.userId);
  // One from a stranger goes to the list of the others, and can be declined.
  const cold = await stranger.createRoom({ name: 'Cold call', preset: 'private_chat' });
  await stranger.invite(cold, me.userId);

  const inboxTab = page.getByTestId('inbox-tab');
  await eventually(async () => (await inboxTab.locator('xpath=..').innerText()).includes('2'), {
    timeout: 60_000,
  });
  await inboxTab.click();
  await page.getByText('Planning', { exact: true }).waitFor(PATIENCE);
  assert.equal(await page.getByText('Cold call', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Accept', exact: true }).click();
  await title.getByText('Planning', { exact: true }).waitFor(PATIENCE);

  await inboxTab.click();
  await page.getByText('Public', { exact: true }).first().click();
  await page.getByText('Cold call', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Decline', exact: true }).click();
  await page.getByText('Cold call', { exact: true }).waitFor({ state: 'detached', ...PATIENCE });

  // A direct chat is started with a user ID. It is listed under the direct
  // tab, and recorded as a direct chat for the account's other devices.
  await page.goto(`${base}/#/direct/`);
  await page.getByRole('button', { name: 'Direct Message' }).click();
  await page.locator('input[name="userIdInput"]').fill(friend.userId);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForURL(/#\/direct\/!/, PATIENCE);
  await page.getByTestId('timeline').waitFor(PATIENCE);
  const direct = await eventually(async () => {
    const content = await me.getAccountData('m.direct').catch(() => undefined);
    return content?.[friend.userId]?.[0];
  });
  await row(direct).waitFor(PATIENCE);

  // A space is made from the sidebar and opens with its own list.
  await page.getByTestId('create-tab').click();
  await page.getByText('Create Space', { exact: true }).click();
  await page.locator('input[name="nameInput"]').fill('Guild');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.waitForURL(/#\/!/, PATIENCE);
  await page.getByText('Guild', { exact: true }).first().waitFor(PATIENCE);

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
    JSON.stringify({ browser: browserName, create: true, join: true, invites: true, direct: true })
  );
  await context.close();
} finally {
  await browser.close();
}
