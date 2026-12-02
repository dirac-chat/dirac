// Drives the smaller parts of the room timeline in the real app against a
// real homeserver: the text of deleted messages this device kept, and the
// notes and marks around a message. Needs a homeserver and accounts; see the
// README.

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
const done = {};
const pages = [];

/** The app in a browser of its own, logged in to an account. */
const newDevice = async (account, settings) => {
  const context = await browser.newContext();
  // Device-wide settings as the user left them, before the app first reads
  // them.
  if (settings)
    await context.addInitScript((stored) => {
      if (localStorage.getItem('settings') === null) localStorage.setItem('settings', stored);
    }, JSON.stringify(settings));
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
  pages.push(page);
  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

const openRoom = async (page, roomId, name) => {
  await page.getByTestId('home-tab').click(PATIENCE);
  await page.locator(`[data-room-id="${roomId}"]`).getByText(name, { exact: true }).click(PATIENCE);
  await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
};

/** Deletes an event as its sender's other device would. */
const redact = (who, roomId, eventId, reason) =>
  who.put(
    `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(
      eventId
    )}/redact-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    reason ? { reason } : {}
  );

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const details = await me.createRoom({ name: 'Details', preset: 'public_chat' });
  await friend.join(details);
  // Deleted before this device ever showed it: nothing of it was kept.
  const unseen = await friend.send(details, 'gone before anyone looked');
  await redact(friend, details, unseen);
  await friend.send(details, 'the plan is on the board');

  const page = await newDevice(accounts[0], { notificationSettings: { keywords: ['lighthouse'] } });

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const deletedRows = timeline
    .locator('[data-item-id]')
    .filter({ hasText: 'This message has been deleted' });
  const openOptions = async (row) => {
    await row.hover();
    await row.getByRole('button', { name: 'Message options' }).click();
  };

  await openRoom(page, details, 'Details');
  await message('the plan is on the board').waitFor(PATIENCE);

  // The text of a deleted message that was shown here is kept on this
  // device: its row stays, and the text can be brought back from its menu.
  const secret = await friend.send(details, 'meet at the north gate');
  await message('meet at the north gate').waitFor(PATIENCE);
  await redact(friend, details, secret, 'wrong gate');
  await message('meet at the north gate').waitFor({ state: 'detached', ...PATIENCE });
  const deleted = deletedRows.filter({ hasText: 'wrong gate' });
  await deleted.waitFor(PATIENCE);
  // The one deleted before it was shown left nothing to show.
  assert.equal(await deletedRows.count(), 1);

  await openOptions(deleted);
  await page.getByRole('button', { name: 'Show Hidden Content' }).click();
  const kept = deleted.getByText('meet at the north gate', { exact: true });
  await kept.waitFor(PATIENCE);
  assert.equal(
    await kept.evaluate((node) => getComputedStyle(node).textDecorationLine),
    'line-through'
  );
  await openOptions(deleted);
  await page.getByRole('button', { name: 'Hide Hidden Content' }).click();
  await kept.waitFor({ state: 'detached', ...PATIENCE });
  // A message that is not deleted has nothing hidden to show.
  await openOptions(message('the plan is on the board'));
  await page.getByRole('button', { name: 'Copy Link' }).waitFor(PATIENCE);
  assert.equal(await page.getByRole('button', { name: 'Show Hidden Content' }).count(), 0);
  await page.keyboard.press('Escape');
  done.deletedText = true;

  // What in a message names the user, or is one of their keywords, is marked
  // inside the text: their user name and the keyword here, as whole words.
  // Their own messages mark nothing.
  const myName = me.userId.slice(1).split(':')[0];
  await friend.send(details, `is ${myName} coming to the lighthouse tonight?`);
  await friend.send(details, 'lighthouses are tall');
  await me.send(details, 'the lighthouse is mine to keep');
  const marks = (text) => message(text).locator('mark').allInnerTexts();
  await message('coming to the lighthouse tonight').waitFor(PATIENCE);
  await message('the lighthouse is mine to keep').waitFor(PATIENCE);
  const marked = await marks('coming to the lighthouse tonight');
  assert.ok(marked.includes(myName), JSON.stringify(marked));
  assert.ok(marked.includes('lighthouse'), JSON.stringify(marked));
  assert.deepEqual(await marks('lighthouses are tall'), []);
  assert.deepEqual(await marks('the lighthouse is mine to keep'), []);
  done.marks = true;

  // A room picked by its ID from the composer's suggestions links to it
  // with the servers that can find it.
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  await page.keyboard.type('notes go in #Details');
  const suggestions = page.locator('div[tabindex="-1"]', {
    has: page.getByText('Rooms', { exact: true }),
  });
  await suggestions.getByRole('button', { name: 'Details' }).click(PATIENCE);
  await eventually(async () => (await composer.innerText()).includes('#Details'));
  await page.keyboard.type('from now on');
  await page.keyboard.press('Enter');
  const linked = await eventually(async () =>
    (
      await friend.latest(details)
    ).find((event) => event.content?.formatted_body?.includes('from now on'))
  );
  assert.ok(
    linked.content.formatted_body.includes(
      `href="https://matrix.to/#/${details}?via=${me.server}"`
    ),
    linked.content.formatted_body
  );
  done.via = true;

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const shown = await Promise.all(
      pages.map(async (page) => {
        const text = await page.evaluate(() => document.body.innerText).catch(() => '');
        return `URL: ${page.url()}\nPAGE: ${text.slice(-1500)}`;
      })
    );
    shown.forEach((text) => console.error(text));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, ...done }));
} finally {
  await browser.close();
}
