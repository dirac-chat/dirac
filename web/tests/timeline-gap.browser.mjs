// An open room over a gap in its sync, in the real app against a real
// homeserver: while the user reads further up in the room, the app's room
// sync is held back and more messages arrive than one sync answer carries.
// From the moment the sync comes back, every animation frame is sampled: the
// rows that were on the screen stay the same elements, and the row being read
// does not move. Scrolling down then loads the missing messages in place,
// where the gap is. A refusal of the homeserver is said there, with the way to
// try again; while the connection drops, or the homeserver is out of order, the
// row goes on saying that they load, and they come by themselves after it.
// Then the app is closed, another device writes a
// screenful, and the app opens again on the room: the screenful is there
// without a scroll, with no gap row in view. Needs two accounts; see the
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
import { watchKeptShown } from './support/keptShown.mjs';
import { syncGate } from './support/syncGate.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

/** Messages before the time away, all loaded and read through. */
const BEFORE = 40;
/** Messages during it: far more than one answer of the room sync carries. */
const AWAY = 120;
/** Messages while the app is closed: more than a screen shows. */
const LATER = 60;

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };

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
  const room = await writer.createRoom({ name: 'Gap', preset: 'public_chat' });
  await reader.join(room);
  for (let index = 1; index <= BEFORE; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await writer.send(room, `Before ${index}`);
  }

  // While `away`, the room sync waits at the gate; `returned` is set once an
  // answer carrying the newest message went to the app.
  let away = false;
  /** @type {(() => void)[]} */
  let held = [];
  let newest = '';
  let returned = false;
  // What becomes of the requests for the missing messages, and how many of
  // them met it.
  /** @type {'drop' | { status: number, errcode: string, error: string } | undefined} */
  let pages;
  let failed = 0;
  gate = await syncGate(homeserver, {
    refuseRequest: (_, url) => {
      if (!pages || !url.pathname.endsWith('/messages')) return undefined;
      failed += 1;
      return pages;
    },
    waitForRoomSync: () => {
      if (!away) return undefined;
      return new Promise((resolve) => {
        held.push(() => resolve(undefined));
      });
    },
    mapRoomSync: (body) => {
      if (newest && JSON.stringify(body).includes(newest)) returned = true;
      return body;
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
  await page.locator(`[data-room-id="${room}"]`).getByText('Gap', { exact: true }).click(PATIENCE);
  await message(`Before ${BEFORE}`).first().waitFor(PATIENCE);

  // What the timeline shows, for a failure's report.
  const showing = () =>
    timeline.evaluate((scroll) => ({
      top: scroll.scrollTop,
      height: scroll.scrollHeight,
      rows: [...scroll.querySelectorAll('[data-item-id]')].map((row) =>
        (row.textContent ?? '').slice(0, 60)
      ),
    }));

  // Up to the room's start, so that every message before is loaded.
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return (await message('Before 1').count()) > 0;
    },
    { timeout: 90_000, every: 400 }
  ).catch(async (error) => {
    console.log(JSON.stringify(await showing(), null, 1));
    throw error;
  });
  // Reading in the middle.
  const reading = message('Before 20').first();
  await reading.scrollIntoViewIfNeeded();
  await pause(1_000);

  // Away: the sync on its way comes back with the first message, and the
  // next one waits at the gate while the rest is sent.
  away = true;
  await writer.send(room, 'Away 1');
  await eventually(async () => held.length > 0, { timeout: 60_000, every: 200 });
  for (let index = 2; index <= AWAY; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    newest = await writer.send(room, `Away ${index}`);
  }

  // Every frame from now on: how many of the rows on the screen are gone or
  // replaced, and where the row being read is.
  await timeline.evaluate((scroll, readingText) => {
    const rows = [...scroll.querySelectorAll('[data-item-id]')];
    const anchor = rows.find((row) => row.textContent?.includes(readingText));
    if (!anchor) throw new Error('the row being read is not there');
    const top = () => anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    const start = top();
    /** @type {{ lost: number, moved: number, gap: boolean }[]} */
    const frames = [];
    let sampling = true;
    const sample = () => {
      frames.push({
        lost: rows.filter((row) => !row.isConnected).length,
        moved: Math.abs(top() - start),
        gap: scroll.querySelector('[data-timeline-gap]') !== null,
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
  }, 'Before 20');

  pages = { status: 403, errcode: 'M_FORBIDDEN', error: 'no' };
  away = false;
  const waiting = held;
  held = [];
  waiting.forEach((release) => release());
  await eventually(async () => returned, { timeout: 60_000, every: 200 });
  // The answer with the gap reaches the timeline after the backend handled it.
  await pause(5_000);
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
  const moved = sampled.frames.filter((frame) => frame.moved > 1);
  assert.equal(
    moved.length,
    0,
    `the row being read moved in ${moved.length} frames, by up to ${Math.max(
      ...moved.map((frame) => frame.moved)
    )} px`
  );

  // Down to the gap. The homeserver refuses what is missing: the row in the
  // gap says so, with the way to try again.
  const gapRow = page.locator('[data-timeline-gap]');
  const retry = gapRow.getByRole('button', {
    name: 'Could not load the missing messages. Try again',
  });
  await gapRow.first().evaluate((row) => row.scrollIntoView({ block: 'center' }));
  await retry.waitFor(PATIENCE);

  // Tried again, with the connection dropping each request, and then with the
  // homeserver out of order: nothing in view changes, and the row goes on
  // saying that they load. They come by themselves once it answers.
  pages = 'drop';
  failed = 0;
  await retry.click(PATIENCE);
  await gapRow.getByText('Loading missing messages…').waitFor(PATIENCE);
  const gapAt = await gapRow.first().getAttribute('data-timeline-gap');
  const firstAfter = await timeline.evaluate((scroll) => {
    const rows = [...scroll.querySelectorAll('[data-timeline-gap], [data-item-id]')];
    const gap = rows.findIndex((row) => row.hasAttribute('data-timeline-gap'));
    const row = rows.slice(gap).find((item) => item.hasAttribute('data-item-id'));
    return Number(row?.textContent?.match(/Away (\d+)(?!\d)/)?.[1]);
  });
  assert.ok(firstAfter > 2, `the gap is not among the messages from the time away: ${firstAfter}`);
  const inSight = await timeline.evaluate((scroll) => {
    const box = scroll.getBoundingClientRect();
    return [...scroll.querySelectorAll('[data-item-id]')]
      .filter((row) => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > box.top && rect.top < box.bottom;
      })
      .map((row) => `[data-item-id="${row.getAttribute('data-item-id')}"]`);
  });
  const stopWatching = await watchKeptShown(page, {
    shown: [`[data-timeline-gap="${gapAt}"] button[disabled]`, ...inSight],
    hidden: ['[data-testid="timeline"][data-timeline-loading]'],
  });
  await eventually(async () => failed > 3, { timeout: 60_000, every: 100 });
  pages = { status: 502, errcode: 'M_UNKNOWN', error: 'out of order' };
  await pause(6_000);
  const kept = await stopWatching();
  assert.ok(kept.checks > 10, 'too few checks');
  assert.deepEqual(kept.broken, [], 'the room changed while the gap could not load');
  pages = undefined;
  await page
    .locator(`[data-timeline-gap="${gapAt}"]`)
    .waitFor({ state: 'detached', timeout: 60_000 });
  // The mark goes a moment before the rows come in its place.
  await message(`Away ${firstAfter - 1}`)
    .first()
    .waitFor({ state: 'attached', ...PATIENCE });
  console.log(`the gap loaded by itself after ${failed} failed requests`);

  // From the top of it down to the newest message: the missing ones are in
  // place, in order, and each comes once.
  await message('Before 20')
    .first()
    .evaluate((row) => row.scrollIntoView({ block: 'center' }));
  // One page may leave a smaller gap, which loads as it comes near the view.
  // The rows below it are there before its own, so the walk starts after them.
  await eventually(
    async () => {
      const { gaps, rows } = await timeline.evaluate((scroll) => ({
        gaps: scroll.querySelectorAll('[data-timeline-gap]').length,
        rows: [...scroll.querySelectorAll('[data-item-id]')].flatMap((row) => {
          const found = (row.textContent ?? '').match(/Away (\d+)(?!\d)/);
          return found ? [Number(found[1])] : [];
        }),
      }));
      return gaps === 0 && rows.includes(1) && rows.length === Math.max(...rows);
    },
    { timeout: 60_000, every: 100 }
  );
  /** @type {string[]} */
  const seen = [];
  // The gap shows as its own row, in a frame sampled or on the way down (it
  // loads as soon as it is near the view), or the test proves nothing.
  let gapShown = sampled.frames.some((frame) => frame.gap);
  const remember = async () => {
    gapShown ||= (await page.locator('[data-timeline-gap]').count()) > 0;
    const texts = await timeline
      .locator('[data-item-id]')
      .evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
    texts.forEach((text) => {
      const found = text.match(/(Before|Away) (\d+)(?!\d)/);
      if (found && !seen.includes(found[0])) seen.push(found[0]);
    });
  };
  await eventually(
    async () => {
      await remember();
      await timeline.evaluate((scroll) => scroll.scrollBy({ top: 300 }));
      await pause(150);
      await remember();
      return (
        seen.includes(`Away ${AWAY}`) && (await page.locator('[data-timeline-gap]').count()) === 0
      );
    },
    { timeout: 180_000, every: 100 }
  );
  assert.ok(gapShown, 'no gap row showed: the sync had no gap');
  // Seen top to bottom: the messages from the time away, each once, in order.
  assert.deepEqual(
    seen.filter((label) => label.startsWith('Away')),
    Array.from({ length: AWAY }, (_, index) => `Away ${index + 1}`),
    'the messages from the time away are not all there, in order'
  );
  console.log(`messages seen in order after the gap: ${seen.length}`);

  // Closed, while another device writes a screenful; opened again on the
  // room. The room opens on what it held, and its sync brings the newest
  // messages only: what is right above them loads by itself.
  const roomUrl = page.url();
  await page.close();
  for (let index = 1; index <= LATER; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await writer.send(room, `Later ${index}`);
  }
  const again = await context.newPage();
  await keepLinkPreviewsOff(again);
  await again.addLocatorHandler(signInPrompt(again), () => continueForNow(again, PATIENCE));
  again.on('pageerror', (error) => errors.push(error.message));
  again.on('console', (line) => consoleLines.push(`${line.type()}: ${line.text()}`));
  await again.goto(roomUrl);
  const reopened = again.getByTestId('timeline');
  await reopened
    .locator('[data-item-id]')
    .filter({ hasText: new RegExp(`Later ${LATER}(?!\\d)`) })
    .first()
    .waitFor(PATIENCE);
  // What is in view, never scrolled: the rows' labels, and whether a gap row
  // is among them.
  const inView = () =>
    reopened.evaluate((scroll) => {
      const box = scroll.getBoundingClientRect();
      const visible = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.bottom > box.top && rect.top < box.bottom;
      };
      return {
        gap: [...scroll.querySelectorAll('[data-timeline-gap]')].some(visible),
        labels: [...scroll.querySelectorAll('[data-item-id]')]
          .filter(visible)
          .map((row) => (row.textContent ?? '').match(/(Before|Away|Later) (\d+)(?!\d)/)?.[0])
          .filter(Boolean),
      };
    });
  /** @type {{ gap: boolean, labels: string[] } | undefined} */
  let view;
  await eventually(
    async () => {
      view = await inView();
      const later = view.labels.filter((label) => label.startsWith('Later'));
      const first = LATER - later.length + 1;
      return (
        !view.gap &&
        later.length >= 8 &&
        later.length === view.labels.length &&
        later.every((label, index) => label === `Later ${first + index}`)
      );
    },
    { timeout: 30_000, every: 200 }
  ).catch((error) => {
    console.log(JSON.stringify(view, null, 1));
    throw error;
  });
  console.log(`reopened on a full screen: ${view?.labels.length} messages in view`);
  await context.close();
};

try {
  await run();
  assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`);
  console.log('timeline-gap: ok');
} catch (error) {
  console.log(consoleLines.slice(-60).join('\n'));
  throw error;
} finally {
  gate?.close();
  await browser.close();
}
