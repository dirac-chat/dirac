// Drives the smaller parts of the room timeline in the real app against a
// real homeserver: the text of deleted messages this device kept, and the
// notes and marks around a message. Needs a homeserver and accounts; see the
// README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device } from './support/homeserver.mjs';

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

/** Deletes an event as its sender's other device would. */
const redact = (who, roomId, eventId, reason) =>
  who.put(
    `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(
      eventId
    )}/redact-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    reason ? { reason } : {}
  );

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  const details = await me.createRoom({ name: 'Details', preset: 'public_chat' });
  await friend.join(details);
  // Deleted before this device ever showed it: nothing of it was kept.
  const unseen = await friend.send(details, 'gone before anyone looked');
  await redact(friend, details, unseen);
  await friend.send(details, 'the plan is on the board');

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const deletedRows = timeline
    .locator('[data-item-id]')
    .filter({ hasText: 'This message has been deleted' });
  const openOptions = async (row) => {
    await row.hover();
    await row.getByRole('button', { name: 'Message options' }).click();
  };

  await page.locator(`[data-room-id="${details}"]`).getByText('Details', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Details', { exact: true }).waitFor(PATIENCE);

  // The text of a deleted message that was shown here is kept on this
  // device: its row stays, and the text can be brought back from its menu.
  const secret = await friend.send(details, 'meet at the north gate');
  await message('meet at the north gate').waitFor(PATIENCE);
  await message('the plan is on the board').waitFor(PATIENCE);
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
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, ...done }));
  await context.close();
} finally {
  await browser.close();
}
