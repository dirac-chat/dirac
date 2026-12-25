// An open thread over a gap in the room's sync, in the real app against a real
// homeserver. While the user reads in the middle of a thread, the app's room
// sync is held back, and more replies arrive than one sync answer carries,
// with messages of the room after them: the sync that comes back brings none
// of the replies. The homeserver refuses them at first. Below the newest reply
// a row says that messages are being loaded, and then that they could not be.
// Once the homeserver gives them they are there, without a click. From the
// moment the sync comes back every animation frame is sampled: the rows that
// were on the screen stay the same elements, and the row being read does not
// move. Then the same at the thread's end, with a click on Try again. Every
// reply is there once, in order, and the room's own timeline counts them all.
// Needs two accounts; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  signInPrompt,
} from './support/homeserver.mjs';
import { watchKeptShown } from './support/keptShown.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

/** Replies before the time away, all loaded. */
const BEFORE = 30;
/** Replies during each time away: more than one answer of the sync carries. */
const AWAY = 40;
/** Messages of the room after them: as many, so that the sync has no reply. */
const LATER = 25;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
const GAP = '[data-timeline-gap]';

const errors = [];
const consoleLines = [];
/** @type {Awaited<ReturnType<typeof syncGate>> | undefined} */
let gate;

const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const run = async () => {
  const reader = await device(homeserver, accounts[0]);
  const writer = await device(homeserver, accounts[1]);
  const room = await writer.createRoom({ name: 'Thread gap', preset: 'public_chat' });
  await reader.join(room);
  const root = await writer.send(room, 'The root');
  const reply = (body) =>
    writer.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    });
  let newestBefore = '';
  for (let index = 1; index <= BEFORE; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    newestBefore = await reply(`Before ${index}`);
  }

  // While `away`, the room sync waits at the gate. While `refusing`, the
  // homeserver gives no thread's replies, after a moment: it is out of order,
  // or, with `forbidding`, will not give them.
  let away = false;
  let refusing = false;
  let forbidding = false;
  let refused = 0;
  /** @type {(() => void)[]} */
  let held = [];
  gate = await syncGate(homeserver, {
    waitForRoomSync: () => {
      if (!away) return undefined;
      return new Promise((resolve) => {
        held.push(() => resolve(undefined));
      });
    },
    waitForRequest: (_, url) =>
      refusing && url.pathname.includes('/relations/') ? pause(1_500) : undefined,
    refuseRequest: (_, url) => {
      if (!refusing || !url.pathname.includes('/relations/')) return undefined;
      refused += 1;
      return forbidding ? { status: 403, errcode: 'M_FORBIDDEN', error: 'no' } : 'not now';
    },
  });

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [gate.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await page.addLocatorHandler(signInPrompt(page), () => continueForNow(page, PATIENCE));
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(gate.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) =>
    // A group's first row has the time right before the text.
    timeline.locator('[data-item-id]').filter({ hasText: new RegExp(`${text}(?!\\d)`) });
  const chip = timeline.locator(`[data-thread-root="${root}"]`);
  await page
    .locator(`[data-room-id="${room}"]`)
    .getByText('Thread gap', { exact: true })
    .click(PATIENCE);
  await chip.getByText(`${BEFORE} replies`).waitFor(PATIENCE);
  await chip.click();
  await page.getByTestId('thread-header').waitFor(PATIENCE);
  await message(`Before ${BEFORE}`).first().waitFor(PATIENCE);

  const toEnd = () =>
    timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop = scroll.scrollHeight;
    });
  // Up to the thread's root, so that every reply before is loaded.
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return (await message('Before 1').count()) > 0;
    },
    { timeout: 90_000, every: 400 }
  );

  /** Replies `name` 1 to AWAY while the room sync is held, then lets it go. */
  const writeAway = async (name, meanwhile) => {
    away = true;
    await writer.send(room, `${name} begins`);
    await eventually(async () => held.length > 0, { timeout: 60_000, every: 200 });
    for (let index = 1; index <= AWAY; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await reply(`${name} ${index}`);
    }
    for (let index = 1; index <= LATER; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await writer.send(room, `${name} in the room ${index}`);
    }
    refusing = true;
    refused = 0;
    const done = await meanwhile();
    away = false;
    const waiting = held;
    held = [];
    waiting.forEach((release) => release());
    return done;
  };

  // Reading in the middle.
  await message('Before 15').first().scrollIntoViewIfNeeded();
  await pause(1_000);
  // Every frame from here on: how many of the rows on the screen are gone or
  // replaced, and where the row being read is.
  await writeAway('First', () =>
    timeline.evaluate((scroll) => {
      const rows = [...scroll.querySelectorAll('[data-item-id]')];
      const anchor = rows.find((row) => /Before 15(?!\d)/.test(row.textContent ?? ''));
      if (!anchor) throw new Error('the row being read is not there');
      const top = () => anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      const start = top();
      /** @type {{ lost: number, moved: number, gap: string | undefined }[]} */
      const frames = [];
      let sampling = true;
      const sample = () => {
        frames.push({
          lost: rows.filter((row) => !row.isConnected).length,
          moved: Math.abs(top() - start),
          gap: scroll.querySelector('[data-timeline-gap]')?.textContent ?? undefined,
        });
        if (sampling) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      // eslint-disable-next-line no-underscore-dangle
      /** @type {any} */ (window).__gapFrames = {
        frames,
        rows: rows.length,
        stop: () => {
          sampling = false;
        },
      };
    })
  );
  await page.locator(GAP).getByText('Loading missing messages…').waitFor(PATIENCE);
  assert.equal(
    await page.locator(GAP).getAttribute('data-timeline-gap'),
    `after:${newestBefore}`,
    'the gap is not below the newest reply'
  );
  await eventually(async () => refused > 1, { timeout: 60_000, every: 100 });
  refusing = false;
  await page.locator(GAP).waitFor({ state: 'detached', ...PATIENCE });
  await message('First 1')
    .first()
    .waitFor({ state: 'attached', ...PATIENCE });
  await pause(500);
  const sampled = await page.evaluate(() => {
    // eslint-disable-next-line no-underscore-dangle
    const { frames, rows, stop } = /** @type {any} */ (window).__gapFrames;
    stop();
    return { frames, rows };
  });
  console.log(`frames sampled: ${sampled.frames.length}, rows watched: ${sampled.rows}`);
  assert.ok(sampled.frames.length > 30, 'too few frames sampled');
  const lost = sampled.frames.filter((frame) => frame.lost > 0);
  assert.equal(lost.length, 0, `rows on the screen went or remounted in ${lost.length} frames`);
  const moved = Math.max(...sampled.frames.map((frame) => frame.moved));
  assert.ok(moved <= 1, `the row being read moved by up to ${moved} px`);

  // Down to the thread's end, with everything from the first time.
  await eventually(
    async () => {
      await toEnd();
      return (await message(`First ${AWAY}`).count()) > 0;
    },
    { timeout: 60_000, every: 200 }
  );
  await pause(500);

  // Again, at the thread's end: the row shows there, and says so when the
  // homeserver refuses the replies. A click loads them.
  forbidding = true;
  const newest = await message(`First ${AWAY}`).first().getAttribute('data-item-id');
  const stopWatching = await writeAway('Second', () =>
    watchKeptShown(page, {
      shown: [`[data-item-id="${newest}"]`, '[data-testid="thread-header"]'],
      hidden: ['[data-testid="timeline"][data-timeline-loading]'],
    })
  );
  const retry = page.locator(GAP).getByRole('button', {
    name: 'Could not load the missing messages. Try again',
  });
  await retry.waitFor(PATIENCE);
  if (process.env.ROOM_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT });
  }
  refusing = false;
  await retry.click(PATIENCE);
  await page.locator(GAP).waitFor({ state: 'detached', ...PATIENCE });
  await message('Second 1')
    .first()
    .waitFor({ state: 'attached', ...PATIENCE });
  const kept = await stopWatching();
  assert.ok(kept.checks > 10, 'too few checks');
  assert.deepEqual(kept.broken, [], 'what the thread showed went away');

  // The whole thread, from its root down: each reply once, in order.
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return (await message('Before 1').count()) > 0;
    },
    { timeout: 60_000, every: 300 }
  );
  /** @type {string[]} */
  const seen = [];
  await eventually(
    async () => {
      const texts = await timeline
        .locator('[data-item-id]')
        .evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
      texts.forEach((text) => {
        const found = text.match(/(Before|First|Second) (\d+)(?!\d)/);
        if (found && !seen.includes(found[0])) seen.push(found[0]);
      });
      await timeline.evaluate((scroll) => scroll.scrollBy({ top: 300 }));
      return seen.includes(`Second ${AWAY}`);
    },
    { timeout: 120_000, every: 150 }
  );
  const numbered = (name, count) =>
    Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);
  assert.deepEqual(
    seen,
    [...numbered('Before', BEFORE), ...numbered('First', AWAY), ...numbered('Second', AWAY)],
    'the thread is not whole, in order'
  );
  console.log(`replies seen in order: ${seen.length}`);

  // Back in the room, the message it started at counts them all.
  await page.getByTestId('thread-header').getByRole('button', { name: 'Back to the room' }).click();
  await eventually(
    async () => {
      if ((await chip.count()) > 0) return true;
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return false;
    },
    { timeout: 90_000, every: 400 }
  );
  await chip.getByText(`${BEFORE + 2 * AWAY} replies`).waitFor(PATIENCE);
  await chip.getByText(`Second ${AWAY}`).waitFor(PATIENCE);
  await context.close();
};

try {
  await run();
  assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`);
  console.log('thread-gap: ok');
} catch (error) {
  console.log(consoleLines.slice(-60).join('\n'));
  throw error;
} finally {
  gate?.close();
  await browser.close();
}
