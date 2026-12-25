// Dirac is closed while the homeserver takes neither reads nor pins: what the
// user did is there when it opens again, in every tab and before the
// homeserver answers, and gets through once it does. The homeserver is behind
// a proxy that refuses those writes. It needs what the `app` suite needs; see
// the README.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';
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
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, account);
const friend = await device(homeserver, peer);
const roomPath = (room) => `/rooms/${encodeURIComponent(room)}`;

/** A room read up to its first message, with one that mentions the user after it. */
const makeRoom = async (title) => {
  const room = await friend.createRoom({
    name: title,
    preset: 'public_chat',
    power_level_content_override: { events: { 'm.room.pinned_events': 0 } },
  });
  await me.join(room);
  const first = await friend.send(room, `${title} read`);
  await me.post(`${roomPath(room)}/read_markers`, { 'm.fully_read': first, 'm.read': first });
  const latest = await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `${title} unread`,
    'm.mentions': { user_ids: [me.userId] },
  });
  return { room, title, first, latest };
};
const read = await makeRoom('Harbor');
const overtaken = await makeRoom('Lighthouse');
const pinned = await makeRoom('Pier');
await friend.setState(pinned.room, 'm.room.pinned_events', '', { pinned: [] });

const marker = async ({ room }) =>
  (
    await me.get(
      `/user/${encodeURIComponent(me.userId)}${roomPath(room)}/account_data/m.fully_read`
    )
  ).event_id;
const pins = async ({ room }) =>
  (await me.get(`${roomPath(room)}/state/m.room.pinned_events/`)).pinned;

let away = false;
const refused = new Set();
const written = [];
const proxy = await matrixProxy(homeserver, async (method, url) => {
  const path = decodeURIComponent(url.pathname);
  const write = /\/(read_markers|receipt|m\.marked_unread|m\.room\.pinned_events)(\/|$)/.exec(path);
  if (!write || method === 'GET' || method === 'OPTIONS') return undefined;
  if (!away) {
    written.push(path);
    return undefined;
  }
  refused.add(path);
  return { status: 502, body: {} };
});
const wasRefused = (what, { room }) =>
  eventually(() => [...refused].some((path) => path.includes(room) && path.includes(what)), {
    ...patience,
  });

const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const errors = [];
const openTab = async () => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  return page;
};
const entry = (page, { room }) => page.locator(`[data-room-id="${room}"]`).first();
const badge = (page, target) => entry(page, target).getByTestId('unread-badge');
const pinButton = (page) => page.getByRole('button', { name: 'Pinned messages' });

try {
  let page = await openTab();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await badge(page, read).waitFor(patience);
  await badge(page, overtaken).waitFor(patience);
  await badge(page, pinned).waitFor(patience);

  // Refused from here on: two rooms marked as read, and a message pinned.
  away = true;
  const markAsRead = async (target) => {
    await entry(page, target).click({ button: 'right' });
    await page.getByRole('button', { name: 'Mark as Read', exact: true }).click();
    await badge(page, target).waitFor({ state: 'detached', timeout: 5_000 });
    await wasRefused('read_markers', target);
  };
  await markAsRead(read);
  await markAsRead(overtaken);
  await entry(page, pinned).click();
  const message = page
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ hasText: `${pinned.title} unread` })
    .first();
  await message.waitFor(patience);
  await message.hover();
  await message.getByRole('button', { name: 'Message options' }).click();
  await page.getByRole('button', { name: 'Pin Message', exact: true }).click();
  await wasRefused('m.room.pinned_events', pinned);
  // The record of it is on its way to the disk.
  await pause(3_000);

  // Closed, and with it the app's worker. Others go on meanwhile: one more
  // pin, and one of the rooms read further on another device.
  await page.close();
  await pause(1_000);
  await friend.setState(pinned.room, 'm.room.pinned_events', '', { pinned: [pinned.first] });
  const further = await friend.send(overtaken.room, `${overtaken.title} later`);
  await me.post(`${roomPath(overtaken.room)}/read_markers`, {
    'm.fully_read': further,
    'm.read': further,
  });
  refused.clear();

  // Open again, the homeserver as before: nothing unread shows, not for a
  // moment.
  page = await openTab();
  await page.addInitScript(
    (rooms) => {
      const seen = new Set();
      Reflect.set(window, 'seenUnread', seen);
      const look = () => {
        rooms.forEach((room) => {
          if (document.querySelector(`[data-room-id="${room}"] [data-testid="unread-badge"]`)) {
            seen.add(room);
          }
        });
        requestAnimationFrame(look);
      };
      look();
    },
    [read.room, overtaken.room]
  );
  await page.goto(`${base}/#/home/${encodeURIComponent(pinned.room)}`);
  const seenUnread = () => page.evaluate(() => [...Reflect.get(window, 'seenUnread')]);
  await entry(page, read).waitFor(patience);
  await eventually(async () => (await pinButton(page).innerText()).includes('2'), patience);
  const other = await openTab();
  await other.goto(`${base}/#/home/${encodeURIComponent(pinned.room)}`);
  await entry(other, read).waitFor(patience);
  await eventually(async () => (await pinButton(other).innerText()).includes('2'), patience);
  await wasRefused('read_markers', read);
  await pause(2_000);
  assert.deepEqual(await seenUnread(), [], 'a room read before the close shows unread');
  assert.equal(await badge(other, read).count(), 0);
  assert.equal(await marker(read), read.first);
  assert.deepEqual(await pins(pinned), [pinned.first]);

  // Taken again: each gets through once, to the room as it is now.
  written.length = 0;
  away = false;
  await eventually(async () => (await marker(read)) === read.latest, patience);
  await eventually(async () => (await pins(pinned)).length === 2, patience);
  assert.deepEqual(await pins(pinned), [pinned.first, pinned.latest]);
  await pause(3_000);
  assert.equal(await marker(overtaken), further, "another device's read went back");
  const times = (what, { room }) =>
    written.filter((path) => path.includes(room) && path.includes(what)).length;
  assert.equal(times('read_markers', read), 1);
  assert.equal(times('m.room.pinned_events', pinned), 1);
  assert.equal(times('read_markers', overtaken), 0);
  assert.deepEqual(await seenUnread(), []);
  assert.ok((await pinButton(page).innerText()).includes('2'));

  // Finished, it is not done again at the next start.
  await page.close();
  await other.close();
  await pause(1_000);
  written.length = 0;
  page = await openTab();
  await page.goto(`${base}/#/home/${encodeURIComponent(read.room)}`);
  await entry(page, read).waitFor(patience);
  await pause(5_000);
  assert.equal(times('m.room.pinned_events', pinned), 0);
  assert.equal(times('read_markers', overtaken), 0);
  assert.deepEqual(errors, []);
  console.log('PASS what the homeserver did not take is there and finished at the next start');
} finally {
  await browser.close();
  proxy.close();
}
process.exit(0);
