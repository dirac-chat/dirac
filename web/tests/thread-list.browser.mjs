// The list of a room's threads beside the room list, in the real app against a
// real homeserver. A room has more threads than the homeserver gives in one
// answer, and the one written in last hangs off its oldest message. The list
// opens on the newest threads, that one first among them. Scrolled to its end
// it goes on by itself; the homeserver refuses once, and then a row says so and
// a click goes on. While it grows, no thread that is listed goes or is
// replaced, and those on the screen do not move. In the end every thread is
// there once, by its newest reply. The same after another room was open, and a
// reply to the oldest thread brings it to the top. Needs two accounts; see the
// README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  signInPrompt,
} from './support/homeserver.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

/** Threads of the room: more than two answers of the homeserver carry. */
const THREADS = 70;
/** Messages of the room after them. */
const LATER = 400;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
const MORE = '[data-more-threads]';

const errors = [];
const consoleLines = [];
/** @type {Awaited<ReturnType<typeof syncGate>> | undefined} */
let gate;

const run = async () => {
  const reader = await device(homeserver, accounts[0]);
  const writer = await device(homeserver, accounts[1]);
  const room = await writer.createRoom({ name: 'Many threads', preset: 'public_chat' });
  const other = await writer.createRoom({ name: 'Another room', preset: 'public_chat' });
  await reader.join(room);
  await reader.join(other);
  await writer.send(other, 'Nothing here');
  // The account wrote it all, on another device: a thread with unread replies
  // is listed whatever its place.
  const reply = (root, body, by = reader) =>
    by.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    });
  /** @type {string[]} */
  const roots = [];
  for (let index = 1; index <= THREADS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const root = await reader.send(room, `Root ${index}`);
    roots.push(root);
    // eslint-disable-next-line no-await-in-loop
    await reply(root, `Reply to ${index}`);
  }
  const [oldest, second] = roots;
  await reply(oldest, 'Late reply');
  // Enough after them that the room opens without the history they are in,
  // where the app would learn of them as well: it reads more than 160 messages
  // back by itself.
  for (let index = 1; index <= LATER; index += 20) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(
      Array.from({ length: 20 }, (_, at) => reader.send(room, `Later ${index + at}`))
    );
  }

  let refusing = false;
  let refused = 0;
  let asked = 0;
  gate = await syncGate(homeserver, {
    refuseRequest: (_, url) => {
      if (!url.pathname.endsWith('/threads')) return undefined;
      // What the app asks for the sake of the counts under messages, over what
      // its first sync left out: it learns of threads there too, sooner or
      // later. Not the list's own request.
      // Refused for good: after a refusal for the moment it would ask less of
      // the homeserver for a while, the list's pages included.
      if (url.searchParams.get('limit') === '50') {
        return { status: 403, errcode: 'M_FORBIDDEN', error: 'no' };
      }
      asked += 1;
      if (!refusing) return undefined;
      refused += 1;
      return { status: 403, errcode: 'M_FORBIDDEN', error: 'no' };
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

  const open = (id, name) =>
    page.locator(`[data-room-id="${id}"]`).getByText(name, { exact: true }).click(PATIENCE);
  const threads = page.locator('[data-thread-id]');
  const listed = () =>
    threads.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-thread-id')));
  const more = page.locator(MORE);

  await open(room, 'Many threads');
  await threads.first().waitFor(PATIENCE);
  const begun = Date.now();
  await eventually(async () => (await listed()).length >= 30, { timeout: 60_000, every: 100 });
  console.log(`the first threads were listed after ${Date.now() - begun} ms`);
  await eventually(async () => (await listed())[0] === oldest, { timeout: 60_000, every: 200 });
  // The end of the list is out of view: nothing asks for more.
  await page.waitForTimeout(1_500);
  // The empty list may have asked for more before the first threads came.
  await eventually(async () => (await more.getAttribute('data-more-threads')) === 'idle', {
    timeout: 30_000,
    every: 50,
  });
  const first = await listed();
  console.log(`listed at first: ${first.length}, asked ${asked} times`);
  assert.ok(first.length < THREADS, 'not the first threads only');

  /**
   * Every frame from here on: how many of the rows listed now are gone or
   * replaced, and, once `mark` was called, how far the row it took moved.
   */
  const watch = () =>
    page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-thread-id]')];
      /** @type {{ lost: number, moved: number }[]} */
      const frames = [];
      let sampling = true;
      /** @type {Element | undefined} */
      let marked;
      let start = 0;
      const sample = () => {
        frames.push({
          lost: rows.filter((row) => !row.isConnected).length,
          moved: marked ? Math.abs(marked.getBoundingClientRect().top - start) : 0,
        });
        if (sampling) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      // eslint-disable-next-line no-underscore-dangle
      /** @type {any} */ (window).__threadFrames = {
        mark: () => {
          marked = rows.at(-1);
          start = marked?.getBoundingClientRect().top ?? 0;
        },
        stop: () => {
          sampling = false;
          return frames;
        },
      };
    });
  const mark = () =>
    // eslint-disable-next-line no-underscore-dangle
    page.evaluate(() => /** @type {any} */ (window).__threadFrames.mark());
  const steady = async (what) => {
    await page.waitForTimeout(500);
    const frames = await page.evaluate(() =>
      // eslint-disable-next-line no-underscore-dangle
      /** @type {any} */ (window).__threadFrames.stop()
    );
    assert.ok(frames.length > 10, `${what}: too few frames sampled`);
    const lost = frames.filter((frame) => frame.lost > 0).length;
    assert.equal(lost, 0, `${what}: threads listed went or remounted in ${lost} frames`);
    const moved = Math.max(...frames.map((frame) => frame.moved));
    assert.ok(moved <= 1, `${what}: the last thread on the screen moved by up to ${moved} px`);
    console.log(`${what}: ${frames.length} frames, nothing went or moved`);
  };

  // Scrolled to the end, with the homeserver refusing: the row says so, and
  // what is listed stays.
  refusing = true;
  await watch();
  await more.scrollIntoViewIfNeeded(PATIENCE);
  await mark();
  const retry = more.getByRole('button', { name: 'Could not load more. Try again' });
  const grown = async () => (await listed()).length > first.length;
  await eventually(async () => (await retry.isVisible()) || grown(), {
    timeout: 60_000,
    every: 50,
  });
  if (await grown()) {
    // A homeserver that lists by the first message (Continuwuity) was asked
    // further ahead, so that no active thread is missing.
    assert.equal(refused, 0, 'the list went on past a refusal');
    console.log('the next threads were there without asking the homeserver');
  } else {
    assert.ok(refused > 0, 'the homeserver was not asked');
    await page.waitForTimeout(1_500);
    assert.ok(await retry.isVisible(), 'the row does not stay');
    assert.deepEqual(await listed(), first, 'a refusal changed the list');
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT });
    }
    // A click goes on.
    refusing = false;
    await retry.click(PATIENCE);
    await eventually(grown, { timeout: 60_000, every: 100 });
  }
  refusing = false;
  await steady('a page more');

  /** Scrolls on until the list has its end, and gives it. */
  const toTheEnd = async () => {
    await eventually(
      async () => {
        if ((await more.count()) === 0) return true;
        await more.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
        return false;
      },
      { timeout: 60_000, every: 200 }
    );
    return listed();
  };
  // By the newest reply: the oldest thread has it, then the last begun.
  const whole = [oldest, ...roots.slice(1).reverse()];
  await watch();
  assert.deepEqual(await toTheEnd(), whole, 'not every thread once, by its newest reply');
  await steady('the rest');

  // After another room the list is whole again.
  await open(other, 'Another room');
  await threads.first().waitFor({ state: 'detached', ...PATIENCE });
  await open(room, 'Many threads');
  await threads.first().waitFor(PATIENCE);
  await eventually(async () => (await listed())[0] === oldest, { timeout: 60_000, every: 200 });
  assert.deepEqual(await toTheEnd(), whole, 'not whole after another room was open');

  // A reply to the one at the end brings it to the top.
  await reply(second, 'One more', writer);
  await eventually(async () => (await listed())[0] === second, { timeout: 60_000, every: 100 });
  assert.deepEqual(
    await listed(),
    [second, oldest, ...roots.slice(2).reverse()],
    'a new reply did not only move its thread'
  );
  console.log(`threads listed: ${whole.length}`);
  await context.close();
};

try {
  await run();
  assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`);
  console.log('thread-list: ok');
} catch (error) {
  console.log(consoleLines.slice(-60).join('\n'));
  throw error;
} finally {
  gate?.close();
  await browser.close();
}
