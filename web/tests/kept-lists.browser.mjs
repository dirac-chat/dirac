// Dirac is closed while the homeserver takes neither the order of the spaces
// nor the pinned rooms: what the user moved and pinned shows when it opens
// again, from the first moment, and is made to the lists as another device
// left them meanwhile once the homeserver takes it. The homeserver is behind a
// proxy that refuses those writes. It needs what the `app` suite needs; see
// the README.
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account) {
  console.log('skipped: this suite needs a homeserver and a test account');
  process.exit(0);
}

const SPACES = 'in.cinny.spaces';
const PINNED = 'chat.dirac.pinned_rooms';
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
const make = (title, more = {}) => me.createRoom({ name: title, ...more });
const makeSpace = (title) => make(title, { creation_content: { type: 'm.space' } });
const [first, second, left, loose] = await Promise.all(
  ['Alder', 'Birch', 'Cedar', 'Dogwood'].map(makeSpace)
);
const [unpinned, pinned, theirs] = await Promise.all(
  ['Harbor', 'Pier', 'Quay'].map((n) => make(n))
);
await me.setAccountData(SPACES, { sidebar: [first, second, left], note: 1 });
await me.setAccountData(PINNED, { room_ids: [unpinned] });
const has = (type) => me.getAccountData(type);

let away = false;
let refused = new Set();
let written = [];
const proxy = await matrixProxy(homeserver, async (method, url) => {
  const path = decodeURIComponent(url.pathname);
  const type = /\/account_data\/(in\.cinny\.spaces|chat\.dirac\.pinned_rooms)$/.exec(path)?.[1];
  if (!type || method !== 'PUT') return undefined;
  if (!away) {
    written.push(type);
    return undefined;
  }
  refused.add(type);
  return { status: 502, body: {} };
});
const bothRefused = () => eventually(() => refused.size === 2, patience);

const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const errors = [];
const openTab = async () => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  return page;
};
/** The spaces on the rail and the pinned rooms, in their order. */
const look = () => ({
  spaces: [...document.querySelectorAll('[data-testid="account-group"] button[data-id]')].map(
    (tile) => tile.dataset.id
  ),
  pinned: [
    ...(document
      .querySelector('[data-category-id="home|pinned"]')
      ?.closest('header')
      ?.parentElement?.querySelectorAll('[data-room-id]') ?? []),
  ].map((row) => row.dataset.roomId),
});
const shows = async (page, expected) => {
  let seen;
  await eventually(async () => {
    seen = await page.evaluate(look);
    return JSON.stringify(seen) === JSON.stringify(expected);
  }, patience).catch(() => assert.deepEqual(seen, expected));
};
const room = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`).first();
const tile = (page, spaceId) => page.locator(`button[data-id="${spaceId}"]`);
const choose = async (page, roomId, entry) => {
  await room(page, roomId).click({ button: 'right' });
  await page.getByRole('button', { name: entry, exact: true }).click();
};

try {
  let page = await openTab();
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await shows(page, { spaces: [first, second, left, loose], pinned: [unpinned] });

  // Refused from here on.
  away = true;
  await tile(page, first).focus();
  await page.keyboard.press('Alt+ArrowDown');
  await shows(page, { spaces: [second, first, left, loose], pinned: [unpinned] });
  await tile(page, left).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await choose(page, pinned, 'Pin Room');
  await shows(page, { spaces: [second, left, first, loose], pinned: [unpinned, pinned] });
  await choose(page, unpinned, 'Unpin Room');
  await shows(page, { spaces: [second, left, first, loose], pinned: [pinned] });
  await bothRefused();
  // The record of it is on its way to the disk.
  await pause(3_000);

  // Closed. Another device leaves a space, moves another one and pins a room.
  await page.close();
  await pause(1_000);
  await me.post(`/rooms/${encodeURIComponent(left)}/leave`, {});
  await me.setAccountData(SPACES, { sidebar: [loose, first, second], note: 2 });
  await me.setAccountData(PINNED, { room_ids: [unpinned, theirs] });
  refused = new Set();

  // Open again, the homeserver as before: neither the old order nor the room
  // that was unpinned shows, not for a moment.
  page = await openTab();
  await page.addInitScript({ content: `window.lookAtLists = ${look};` });
  await page.addInitScript(
    ({ first: a, second: b, unpinned: gone }) => {
      const seen = new Set();
      // Each look the page had, for when one was wrong.
      const looks = [];
      Reflect.set(window, 'seenOld', () => (seen.size === 0 ? [] : [...seen, ...looks]));
      const next = () => {
        const { spaces, pinned: rooms } = Reflect.get(window, 'lookAtLists')();
        const now = JSON.stringify({ spaces, rooms });
        if (looks.at(-1) !== now) looks.push(now);
        if (spaces.includes(a) && spaces.indexOf(a) < spaces.indexOf(b)) seen.add('the old order');
        if (rooms.includes(gone)) seen.add('the unpinned room');
        requestAnimationFrame(next);
      };
      next();
    },
    { first, second, unpinned }
  );
  await page.goto(`${base}/#/home`);
  const seenOld = () => page.evaluate(() => Reflect.get(window, 'seenOld')());
  const settled = { spaces: [loose, second, first], pinned: [theirs, pinned] };
  await shows(page, settled);
  await bothRefused();
  await pause(2_000);
  assert.deepEqual(await seenOld(), []);
  assert.deepEqual((await has(SPACES)).sidebar, [loose, first, second]);

  // Taken again: one write of each, and what the other device did stays.
  written = [];
  away = false;
  await eventually(() => written.length >= 2, patience);
  await pause(3_000);
  assert.deepEqual(await has(SPACES), { sidebar: [loose, second, first], note: 2 });
  assert.deepEqual(await has(PINNED), { room_ids: [theirs, pinned] });
  assert.deepEqual(written.sort(), [PINNED, SPACES]);
  await shows(page, settled);
  assert.deepEqual(await seenOld(), []);

  // Finished, it is not done again at the next start.
  await page.close();
  await pause(1_000);
  written = [];
  page = await openTab();
  await page.goto(`${base}/#/home`);
  await shows(page, settled);
  await pause(5_000);
  assert.deepEqual(written, []);
  assert.deepEqual(errors, []);
  console.log('PASS moved spaces and pinned rooms are there and finished at the next start');
} finally {
  await browser.close();
  proxy.close();
}
process.exit(0);
