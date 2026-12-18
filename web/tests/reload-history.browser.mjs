// Reloads the page with a long room open, again and again, in the real app
// against a real homeserver: every time, the room's older messages load
// above its newest ones without a scroll or a click. After a reload the room
// can open on its newest message alone (the messages before it are behind a
// gap a sync left), placed only once a sync has counted it; older messages
// once stayed away then, under placeholders, until the user went to another
// room and back. It needs a homeserver and two accounts; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

/** How long each sync answer takes on its way, as from a homeserver far away. */
const SYNC_LATENCY = 600;
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
// The app reaches the homeserver through a proxy that holds every sync answer
// back a while: after a reload, the room shows from what the device stored
// before a sync counts it, as it does over a real connection. A slow first
// sync is held back until `releaseSync`; the room's older messages, which
// are not the sync's, still come.
let syncHeld;
let releaseSync = () => undefined;
const holdSync = () => {
  syncHeld = new Promise((resolve) => {
    releaseSync = () => {
      syncHeld = undefined;
      resolve(undefined);
    };
  });
};
const proxy = await matrixProxy(
  homeserver,
  () => undefined,
  async (_method, url) => {
    if (!url.pathname.endsWith('/sync')) return;
    await syncHeld;
    await sleep(SYNC_LATENCY);
  }
);
const loginUrl = `${base}/#/login/${encodeURIComponent(proxy.url)}/`;
const PATIENCE = { timeout: 60_000 };
/** How many messages the room holds: several pages of history. */
const HISTORY = 300;
/** How many times the page is reloaded. */
const RELOADS = Number(process.env.RELOAD_TIMES ?? 30);
/** How long older messages may take to come after the newest one shows. */
const OLDER_WITHIN = 15_000;
/**
 * Rooms with newer activity than the long one: more than the backend readies
 * by itself after a start, so that nothing but the view loads the long
 * room's older messages.
 */
const BUSIER_ROOMS = 9;

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const room = await me.createRoom({ name: 'Reloaded', preset: 'public_chat' });
  await friend.join(room);
  for (let index = 1; index <= HISTORY; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(room, `entry ${index}`);
  }
  const busier = [];
  for (let index = 1; index <= BUSIER_ROOMS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    busier.push(await me.createRoom({ name: `Busier ${index}`, preset: 'public_chat' }));
  }

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const exactRow = (text) =>
    timeline.locator('[data-item-id]').filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) });

  await page.locator(`[data-room-id="${room}"]`).getByText('Reloaded', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Reloaded', { exact: true }).waitFor(PATIENCE);
  await exactRow(`entry ${HISTORY}`).waitFor(PATIENCE);
  await exactRow(`entry ${HISTORY - 60}`).waitFor(PATIENCE);

  // The ways a reload meets the room: someone else writes while the page
  // reloads (the first sync after it leaves part out: the room opens on its
  // newest message, above a gap); the page is gone long enough for the
  // backend's worker to end, and someone writes meanwhile; a plain reload
  // after those, with other rooms busier, where the room opens on what it
  // had and nothing else loads more of it; and a start whose first sync is
  // slow to come, where the room opens from what the device stored and
  // waits for no sync to load its older messages.
  const ways = ['away', 'quiet', 'slow', 'gone', 'quiet', 'slow', 'rest'];
  let newest = HISTORY;
  const stuck = [];
  for (let round = 0; round < RELOADS; round += 1) {
    const way = ways[round % ways.length];
    if (way === 'quiet') {
      for (let index = 0; index < busier.length; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        await me.send(busier[index], `busy ${round}`);
      }
    }
    const roomUrl = page.url();
    consoleLines.length = 0;
    const restart = way === 'gone' || way === 'slow';
    if (restart) {
      // eslint-disable-next-line no-await-in-loop
      await page.goto('about:blank');
      // eslint-disable-next-line no-await-in-loop
      await sleep(3_000);
    }
    if (way === 'slow') holdSync();
    const reloading = restart ? Promise.resolve() : page.reload();
    if (way === 'away' || way === 'gone') {
      for (let sent = 0; sent < 3; sent += 1) {
        newest += 1;
        // eslint-disable-next-line no-await-in-loop
        await friend.send(room, `entry ${newest}`);
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await reloading;
    // eslint-disable-next-line no-await-in-loop
    if (restart) await page.goto(roomUrl);
    // eslint-disable-next-line no-await-in-loop
    await page.getByTestId('room-title').getByText('Reloaded', { exact: true }).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await exactRow(`entry ${newest}`).waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    const firstRows = await timeline.locator('[data-item-id]').count();
    const older = `entry ${newest - 60}`;
    // eslint-disable-next-line no-await-in-loop
    const came = await exactRow(older)
      .waitFor({ timeout: OLDER_WITHIN })
      .then(() => true)
      .catch(() => false);
    releaseSync();
    if (came) {
      console.log(`round ${round} (${way}): opened on ${firstRows} rows, older messages came`);
    } else {
      // eslint-disable-next-line no-await-in-loop
      const rows = await timeline.locator('[data-item-id]').allInnerTexts();
      stuck.push({ round, way, rows: rows.map((row) => row.slice(0, 40)) });
      console.error(
        `STUCK round ${round} (${way}): opened on ${firstRows} rows, now ${JSON.stringify(rows)}`
      );
      console.error(consoleLines.slice(-20).join(' | '));
      if (process.env.ROOM_TEST_SCREENSHOT) {
        // eslint-disable-next-line no-await-in-loop
        await page
          .screenshot({ path: process.env.ROOM_TEST_SCREENSHOT.replace(/\.png$/, `-${round}.png`) })
          .catch(() => undefined);
      }
      // Going to another room and back brings them, as it did then.
      // eslint-disable-next-line no-await-in-loop
      await page
        .locator(`[data-room-id="${busier[0]}"]`)
        .getByText('Busier 1', { exact: true })
        .click();
      // eslint-disable-next-line no-await-in-loop
      await page.getByTestId('room-title').getByText('Busier 1', { exact: true }).waitFor(PATIENCE);
      // eslint-disable-next-line no-await-in-loop
      await page.locator(`[data-room-id="${room}"]`).getByText('Reloaded', { exact: true }).click();
      // eslint-disable-next-line no-await-in-loop
      await exactRow(older).waitFor(PATIENCE);
    }
  }
  assert.deepEqual(stuck, [], 'older messages did not load after a reload');
  assert.deepEqual(errors, []);
};

try {
  // A tall window: what a room opens with after a reload (the last part of
  // it the device stored) does not fill it, and more has to load by itself.
  const context = await browser.newContext({ viewport: { width: 1280, height: 2400 } });
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, reloads: RELOADS, olderAfterReload: true }));
  await context.close();
} finally {
  await browser.close();
  proxy.close();
}
