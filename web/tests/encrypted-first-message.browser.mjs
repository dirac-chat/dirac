// Writes in new encrypted rooms at once in the real app: no first message
// may reach the homeserver unencrypted. A sync can list a new room before
// its encryption event, which reads as "not encrypted" until a later sync
// brings it; here every sync leaves that event out, so the app knows the
// room is encrypted only by asking the homeserver. Rooms are made in the app
// and by another client of the account. Needs a homeserver and an account;
// see the README. ROUNDS sets how many rooms of each kind (2 by default).

/* eslint-disable no-await-in-loop, no-restricted-syntax -- one room after another, as a user makes them */

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, say } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS entry are not set');
  process.exit(0);
}
const rounds = Number(process.env.ROUNDS ?? 2);

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];
const ENCRYPTION = 'm.room.encryption';

/** A sliding sync response without any room's encryption event. */
const withoutEncryption = (body) => {
  let removed = 0;
  Object.values(body.rooms ?? {}).forEach((room) => {
    ['required_state', 'timeline'].forEach((field) => {
      if (!Array.isArray(room[field])) return;
      const kept = room[field].filter((event) => event?.type !== ENCRYPTION);
      removed += room[field].length - kept.length;
      // eslint-disable-next-line no-param-reassign
      room[field] = kept;
    });
  });
  return removed;
};

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  // The backend in a dedicated worker, whose requests the browser lets the
  // suite see; a shared worker's it does not.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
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
  let stripped = 0;
  await context.route(
    (url) => url.pathname.endsWith('/sync') && url.pathname.includes('/_matrix/client/'),
    async (route) => {
      // A sync is a long poll the homeserver may hold for its whole 30 s:
      // longer than Playwright waits for a fetch by default.
      const response = await route.fetch({ timeout: 90_000 }).catch(() => undefined);
      if (!response) {
        await route.abort().catch(() => {});
        return;
      }
      const body = await response.json().catch(() => undefined);
      if (!body || typeof body !== 'object') {
        await route.fulfill({ response });
        return;
      }
      stripped += withoutEncryption(body);
      await route.fulfill({ response, json: body });
    }
  );
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);

  const composer = page.locator('[data-editable-name="RoomInput"]');
  const title = page.getByTestId('room-title');
  const made = [];
  for (let round = 0; round < rounds; round += 1) {
    // Made in the app: it opens, and the first words go as soon as there is
    // a composer.
    const name = `Sealed ${Date.now().toString(36)}-${round}`;
    await page.getByTestId('home-tab').click(PATIENCE);
    await page.getByText('Create Room', { exact: true }).first().click(PATIENCE);
    await page.locator('input[name="nameInput"]').fill(name);
    const encryption = page
      .getByText('End-to-End Encryption', { exact: true })
      .locator('xpath=../..')
      .getByRole('switch');
    await encryption.click();
    assert.equal(await encryption.getAttribute('aria-checked'), 'true');
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await say(page, `first words ${round}`);
    made.push(decodeURIComponent(page.url().match(/(![^/]+)/)[1]));

    // Made by another client of the account: opened from the list as soon
    // as it shows.
    const elsewhere = `Sealed elsewhere ${Date.now().toString(36)}-${round}`;
    const roomId = await me.createRoom({
      name: elsewhere,
      preset: 'private_chat',
      initial_state: [
        { type: ENCRYPTION, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
      ],
    });
    await page.getByTestId('home-tab').click(PATIENCE);
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(elsewhere, { exact: true })
      .click(PATIENCE);
    await title.getByText(elsewhere, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await say(page, `first words elsewhere ${round}`);
    made.push(roomId);
  }
  // The sync did leave the events out.
  assert.ok(stripped >= made.length, `only ${stripped} encryption events left out`);

  // What the homeserver holds of each first message.
  const inClear = [];
  for (const roomId of made) {
    const sent = await eventually(
      async () =>
        (await me.latest(roomId, 30)).find(
          (event) =>
            event.state_key === undefined &&
            (event.type === 'm.room.message' || event.type === 'm.room.encrypted')
        ),
      { timeout: 60_000 }
    );
    if (sent.type !== 'm.room.encrypted') inClear.push(roomId);
  }
  console.log(JSON.stringify({ browser: browserName, rooms: made.length, inClear: inClear.length }));
  assert.deepEqual(inClear, [], `${inClear.length} of ${made.length} first messages went out in clear`);
  for (const roomId of made) await me.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {});
};

const context = await browser.newContext();
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
try {
  await run(context, page);
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(consoleLines.slice(-30).join('\n'));
  throw error;
} finally {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  await browser.close();
}
