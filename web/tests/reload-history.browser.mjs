// Reloads the page with a long room open, again and again, in the real app
// against a real homeserver: every time, the room's older messages load
// above its newest ones without a scroll or a click. After a reload the room
// can open on its newest message alone (the messages before it are behind a
// gap a sync left), placed only once a sync has counted it; older messages
// once stayed away then, under placeholders, until the user went to another
// room and back. Some reloads hold the sync back, so that the room shows
// its rows before it is placed, and check that it was. Then a homeserver that
// refuses a room's older messages is asked for them a few times, not without
// pause, and they come once it gives them again. It needs a homeserver and
// two accounts; see the README.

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
// A room whose older messages the homeserver refuses while `refusing` is
// set, after a while, as a homeserver in trouble does: how often they were
// asked for is `historyAsked`.
let refusing;
let historyAsked = 0;
let historyAskedAt = [];
const proxy = await matrixProxy(
  homeserver,
  async (method, url) => {
    if (method !== 'GET' || !url.pathname.endsWith('/messages')) return undefined;
    if (!refusing || !decodeURIComponent(url.pathname).includes(`/rooms/${refusing}/`)) {
      return undefined;
    }
    historyAsked += 1;
    historyAskedAt.push(Date.now());
    await sleep(400);
    return { status: 400, body: { errcode: 'M_UNKNOWN', error: 'Refused by the test' } };
  },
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
/** How long the refused room is watched for requests. */
const REFUSED_FOR = 30_000;
/**
 * How many requests for its older messages are a few, in that time: the
 * view's own (at most `REFUSED_LOADS_MOST`), and those of the backend, which
 * fills the gap a room opens above by itself, with a growing wait of its own.
 * Without pause they were about 70.
 */
const REFUSED_ASKS_MOST = 16;
const REFUSED_LOADS_MOST = 6;
/** How long the refused room may take to load them once they are given again. */
const RECOVERED_WITHIN = 80_000;
// Each page records when the open room's first rows showed, and when the
// room was placed (`data-timeline-placed`), with where the view was then.
const recordOpening = () => {
  const opening = { rowsAt: undefined, placedAt: undefined, scrollTop: undefined, rows: undefined };
  window.diracOpening = opening;
  new MutationObserver(() => {
    const timeline = document.querySelector('[data-testid="timeline"]');
    if (!timeline) return;
    if (opening.rowsAt === undefined && timeline.querySelector('[data-item-id]')) {
      opening.rowsAt = performance.now();
    }
    if (opening.placedAt === undefined && timeline.hasAttribute('data-timeline-placed')) {
      opening.placedAt = performance.now();
      opening.scrollTop = timeline.scrollTop;
      opening.rows = timeline.querySelectorAll('[data-item-id]').length;
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-timeline-placed'],
  });
};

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
  // Created before the busier rooms, and never written to again: not among
  // the rooms the backend readies after a start.
  const refused = await me.createRoom({ name: 'Refused', preset: 'public_chat' });
  for (let index = 1; index <= 120; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(refused, `refused ${index}`);
  }
  const busier = [];
  for (let index = 1; index <= BUSIER_ROOMS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    busier.push(await me.createRoom({ name: `Busier ${index}`, preset: 'public_chat' }));
  }

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  // By the message alone: its row can have the sender's name and the line
  // above new messages in it too.
  const exactRow = (text) =>
    timeline.locator('[data-item-id]').filter({ has: page.getByText(text, { exact: true }) });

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
  // waits for no sync to load its older messages. When the sync is held
  // (`held`, `slow`), the room's count is still last run's: the room
  // renders its first rows, is placed only once it stops waiting for the
  // count, and must load its older messages then.
  const ways = ['away', 'quiet', 'held', 'gone', 'quiet', 'slow', 'rest'];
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
    const held = way === 'slow' || way === 'held';
    if (held) holdSync();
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
    if (held) {
      // eslint-disable-next-line no-await-in-loop
      await page.waitForFunction(() => window.diracOpening?.placedAt !== undefined, null, PATIENCE);
      // eslint-disable-next-line no-await-in-loop
      const opening = await page.evaluate(() => window.diracOpening);
      const late = opening.placedAt - opening.rowsAt;
      console.log(
        `round ${round} (${way}): placed ${Math.round(late)} ms after its ${
          opening.rows
        } rows showed, ${opening.scrollTop} px from the top`
      );
      assert.ok(late >= 100, `round ${round}: the room was placed with its rows (${late} ms)`);
      assert.ok(
        opening.scrollTop < 600,
        `round ${round}: the room filled the view when placed (${opening.scrollTop} px)`
      );
    }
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

  // The homeserver refuses the older messages of a room that does not fill
  // the view: asked for a few times, they are not asked for without pause,
  // first on opening the room and then on a reload that places it late.
  refusing = refused;
  // A message that opens its sender's group has the sender and the time
  // before it, with no space between.
  const refusedRow = (text) =>
    timeline.locator('[data-item-id]').filter({ hasText: new RegExp(`${text}\\s*$`) });
  const watchRefused = async (when) => {
    historyAsked = 0;
    historyAskedAt = [];
    const start = Date.now();
    const shown = consoleLines.length;
    await sleep(REFUSED_FOR);
    const failures = consoleLines
      .slice(shown)
      .filter((line) => line.includes('Failed to load older events')).length;
    console.log(
      `refused (${when}): older messages asked for ${historyAsked} times (at ${historyAskedAt
        .map((at) => at - start)
        .join(', ')} ms), ${failures} loads failed`
    );
    assert.ok(historyAsked >= 1, `${when}: older messages were not asked for at all`);
    assert.ok(
      historyAsked <= REFUSED_ASKS_MOST && failures <= REFUSED_LOADS_MOST,
      `${when}: older messages asked for ${historyAsked} times in ${REFUSED_FOR} ms`
    );
    assert.ok(await refusedRow('refused 120').isVisible(), `${when}: the newest message went`);
    await page.locator('[data-older-failed]').waitFor({ timeout: 5_000 });
  };
  await page.locator(`[data-room-id="${refused}"]`).getByText('Refused', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Refused', { exact: true }).waitFor(PATIENCE);
  await refusedRow('refused 120').waitFor({ state: 'attached', ...PATIENCE });
  await watchRefused('opened');
  holdSync();
  const reloading = page.reload();
  await refusedRow('refused 120').waitFor({ state: 'attached', ...PATIENCE });
  await reloading;
  await page.waitForFunction(() => window.diracOpening?.placedAt !== undefined, null, PATIENCE);
  releaseSync();
  await watchRefused('reloaded');
  // Given again, they come by themselves, and the room no longer says it
  // could not load them.
  refusing = undefined;
  await refusedRow('refused 60').waitFor({ timeout: RECOVERED_WITHIN });
  await page.locator('[data-older-failed]').waitFor({ state: 'detached', timeout: 5_000 });
  console.log('refused: older messages came once given again');
  assert.deepEqual(errors, []);
};

try {
  // A tall window: what a room opens with after a reload (the last part of
  // it the device stored) does not fill it, and more has to load by itself.
  const context = await browser.newContext({ viewport: { width: 1280, height: 2400 } });
  await context.addInitScript(recordOpening);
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
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      reloads: RELOADS,
      olderAfterReload: true,
      refusedAskedAFewTimes: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
  proxy.close();
}
