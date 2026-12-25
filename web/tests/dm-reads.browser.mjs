// A direct chat open at its newest message, in a window in use, is read with
// every message that comes: the receipt goes out at once, and nothing of the
// chat stays unread. Other clients read the chat before and left receipts of
// every kind, and what comes cannot be decrypted, so that the homeserver is
// asked for its counts. A homeserver that limits, fails or delays the read gets
// it all the same, and a view whose height changes (a phone's keyboard) stays
// at the newest message and reads on. Mark as Read that the homeserver refuses says so and is
// tried again from there. It needs what the `app` suite needs; see the
// README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { directChat, friendsView } from './support/dmReads.mjs';
import { eventually } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account || !peer) {
  console.log('skipped: this suite needs a homeserver and two test accounts');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const name = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[name]
  ? await engines[name].launch()
  : await chromium.launch({ channel: name });
const patience = { timeout: 60_000 };
/** From a message on screen to its receipt on the way, at most. */
const AT_ONCE = 500;
const ROUNDS = Number(process.env.DM_READS_ROUNDS ?? 6);
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const chat = await directChat(homeserver, account, peer);
const { roomId, write } = chat;

const reads = [];
let refuse = false;
/** Answers given to the next reads instead of the homeserver's, in turn. */
let faulty = [];
/** How many of the next reads never get an answer, as on a poor connection. */
let lost = 0;
/** How long every read is held on its way, as a slow homeserver does. */
let slowness = 0;
const proxy = await matrixProxy(homeserver, async (method, url, headers) => {
  if (method !== 'POST' || !/\/(read_markers|receipt\/.*)$/.test(url.pathname)) return undefined;
  // An empty marker only keeps the account online: it is no read.
  if (headers['content-length'] === '2') return undefined;
  if (!decodeURIComponent(url.pathname).includes(roomId)) return undefined;
  if (refuse) {
    return { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Test refusal' } };
  }
  if (lost > 0) {
    lost -= 1;
    return new Promise(() => undefined);
  }
  if (faulty.length > 0) return faulty.shift();
  reads.push(performance.now());
  if (slowness > 0) await pause(slowness);
  return undefined;
});

const faults = [];
try {
  const page = await browser.newPage();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const entry = page.locator(`[data-room-id="${roomId}"]`).first();
  await entry.waitFor(patience);
  await entry.click();
  const rows = page.getByTestId('timeline').locator('[data-item-id]');
  await rows.last().waitFor(patience);
  // A sign-in can open a dialog of its own (about the account's keys).
  await pause(3000);
  const dialogs = page.locator('#portalContainer > *');
  if (await dialogs.count()) {
    console.log(`closing: ${(await dialogs.first().innerText()).slice(0, 80)}`);
    await page.keyboard.press('Escape');
  }
  // The user writes there: the pointer is off the row, whose badge shows.
  await page.locator('[data-editable-name="RoomInput"]').click();
  const badge = entry.getByTestId('unread-badge');
  const lastRow = () => rows.last().getAttribute('data-item-id');
  await pause(5000);

  for (let round = 0; round < ROUNDS; round += 1) {
    /* eslint-disable no-await-in-loop */
    const before = await lastRow();
    reads.length = 0;
    await write();
    while ((await lastRow()) === before) await pause(10);
    const shown = performance.now();
    const read = await eventually(() => reads[0], { timeout: 15_000 }).catch(() => undefined);
    const took = read === undefined ? undefined : Math.round(read - shown);
    console.log(`round ${round}: receipt ${took ?? 'never'} ms after the message showed`);
    if (took === undefined) faults.push(`round ${round}: the open chat was not read`);
    else if (took > AT_ONCE) faults.push(`round ${round}: read only after ${took} ms`);
    await badge
      .waitFor({ state: 'detached', timeout: 5_000 })
      .catch(() => faults.push(`round ${round}: the open chat stays unread`));
    await pause(round % 2 ? 1500 : 100);
    /* eslint-enable no-await-in-loop */
  }

  // A phone's keyboard opens as the view has just been scrolled to its end, or
  // closes and opens while the app is in the background: the view stays at the
  // newest message, and what comes next is read.
  const keyboard = (inBackground) =>
    page.getByTestId('timeline').evaluate(async (timeline, hidden) => {
      const scroll = [timeline, ...timeline.querySelectorAll('*')].find(
        (element) => element.scrollHeight > element.clientHeight + 400
      );
      const height = scroll.clientHeight;
      const frames = async () => {
        for (let frame = 0; frame < 3; frame += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise(requestAnimationFrame);
        }
      };
      scroll.style.maxHeight = `${height - 300}px`;
      await frames();
      scroll.style.maxHeight = '';
      // Laid out taller, the view is put at its end, as for a message that
      // comes then; the scroll is told with the next frame.
      scroll.getBoundingClientRect();
      if (!hidden) {
        scroll.scrollTop -= 10;
        scroll.scrollTop = scroll.scrollHeight;
      }
      scroll.style.maxHeight = `${height - (hidden ? 300 : 200)}px`;
      if (hidden) document.dispatchEvent(new Event('visibilitychange'));
      await frames();
      const below = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
      scroll.style.maxHeight = '';
      await frames();
      return Math.round(below);
    }, inBackground);
  for (let index = 0; index < 2; index += 1) {
    /* eslint-disable no-await-in-loop */
    const inBackground = index === 1;
    const what = inBackground ? 'keyboard in the background' : 'keyboard';
    const below = await keyboard(inBackground);
    if (below > 2) faults.push(`${what}: the view is ${below} px off the newest message`);
    reads.length = 0;
    await write();
    await eventually(() => reads[0], { timeout: 10_000 }).catch(() =>
      faults.push(`${what}: the open chat was not read`)
    );
    console.log(`${what}: ${below} px off the newest message, ${reads.length} reads`);
    if (await page.getByText('Jump to Latest').count()) {
      await page.getByText('Jump to Latest').click();
    }
    /* eslint-enable no-await-in-loop */
  }

  // The homeserver limits how fast reads come, fails, or takes its time: the
  // read goes through all the same, while the chat is just left open.
  const limited = {
    status: 429,
    body: { errcode: 'M_LIMIT_EXCEEDED', error: 'Too many requests', retry_after_ms: 1500 },
  };
  const limitedBare = { status: 429, body: { errcode: 'M_LIMIT_EXCEEDED', error: 'Too many' } };
  const failed = { status: 502, body: { errcode: 'M_UNKNOWN', error: 'Bad gateway' } };
  const view = await friendsView(chat);
  const troubles = [
    { what: 'one 429', answers: [limited] },
    { what: 'three 429s in a row', answers: [limited, limitedBare, limited] },
    { what: 'two 502s in a row', answers: [failed, failed] },
    { what: 'answers held for 8 s', held: 8_000 },
    // A request without an answer may still be at work: it is sent once more
    // after 20 s, and anew only once both have timed out, after 30 s each.
    { what: 'a read lost on its way', gone: 1, after: 18_000, within: 26_000 },
    { what: 'two reads lost on their way', gone: 2, after: 48_000, within: 65_000 },
  ];
  for (let index = 0; index < troubles.length; index += 1) {
    /* eslint-disable no-await-in-loop */
    const { what, answers = [], held = 0, gone = 0, after = 0, within = 45_000 } = troubles[index];
    faulty = [...answers];
    slowness = held;
    lost = gone;
    await write();
    // One more while the read of the first is refused or on its way.
    await pause(700);
    const newest = await write();
    const started = performance.now();
    const seen = await view.readOf(newest, { timeout: within });
    const took = Math.round(performance.now() - started);
    console.log(`${what}: ${seen ? `read after ${took} ms` : 'never read'}`);
    if (!seen) faults.push(`${what}: the open chat was not read`);
    else if (took < after) faults.push(`${what}: sent again after only ${took} ms`);
    await badge
      .waitFor({ state: 'detached', timeout: 15_000 })
      .catch(() => faults.push(`${what}: the open chat stays unread`));
    if (faulty.length) faults.push(`${what}: ${faulty.length} answers were never asked for`);
    faulty = [];
    slowness = 0;
    /* eslint-enable no-await-in-loop */
  }

  // The same for Mark as Read, on the chat left unread.
  const leave = async () => {
    await page.getByTestId('home-tab').click();
    await page.goto(`${base}/#/home/`);
    await rows.first().waitFor({ state: 'detached', ...patience });
  };
  const markRead = async () => {
    await entry.click({ button: 'right' });
    await page.getByRole('button', { name: 'Mark as Read', exact: true }).click();
  };
  await leave();
  for (let index = 0; index < troubles.length; index += 1) {
    /* eslint-disable no-await-in-loop */
    const { what, answers = [], held = 0, gone = 0, after = 0, within = 45_000 } = troubles[index];
    const newest = await write();
    await badge.waitFor(patience);
    faulty = [...answers];
    slowness = held;
    lost = gone;
    await markRead();
    const started = performance.now();
    const seen = await view.readOf(newest, { timeout: within });
    const took = Math.round(performance.now() - started);
    console.log(`Mark as Read, ${what}: ${seen ? `read after ${took} ms` : 'never read'}`);
    if (!seen) faults.push(`Mark as Read, ${what}: the chat was not read`);
    else if (took < after) faults.push(`Mark as Read, ${what}: sent again after only ${took} ms`);
    await page.mouse.move(4, 4);
    await badge
      .waitFor({ state: 'detached', timeout: 15_000 })
      .catch(() => faults.push(`Mark as Read, ${what}: the chat stays unread`));
    faulty = [];
    slowness = 0;
    /* eslint-enable no-await-in-loop */
  }
  await view.close();

  // Refused, Mark as Read says so; tried again from there, it reads the room.
  await write();
  await badge.waitFor(patience);
  refuse = true;
  await markRead();
  const notice = page
    .getByRole('paragraph')
    .filter({ hasText: 'Could not mark the room as read.' });
  await notice.waitFor(patience);
  // The count went with the click and comes back with the refusal.
  await badge.waitFor({ timeout: 2_000 }).catch(() => {
    throw new Error('a refused read leaves the room unread');
  });
  refuse = false;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await notice.waitFor({ state: 'detached', ...patience });
  await page.mouse.move(4, 4);
  await badge.waitFor({ state: 'detached', ...patience });
  assert.deepEqual(faults, []);
  console.log('PASS an open direct chat is read at once, and a refused Mark as Read says so');
} finally {
  if (faults.length) console.log(faults.join('\n'));
  proxy.close();
  await browser.close();
}
