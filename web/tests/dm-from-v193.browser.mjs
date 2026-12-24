// A direct chat made in v1.9.3, written in and read there by both people, goes
// on in Dirac: the chat the account opens in Dirac is read with every message
// the friend sends from v1.9.3, the friend's v1.9.3 shows it read, and nothing
// of it stays unread, before and after the chat is opened again.
// V193_TEST_URL is the address of a served v1.9.3 web build. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { friendsView } from './support/dmReads.mjs';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  say,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const v193 = process.env.V193_TEST_URL;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!v193 || !homeserver || !account || !peer) {
  console.log('skipped: this suite needs V193_TEST_URL, a homeserver and two test accounts');
  process.exit(0);
}
const engines = { chromium, firefox, webkit };
const engine = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[engine]
  ? await engines[engine].launch()
  : await chromium.launch({ channel: engine });
const PATIENCE = { timeout: 60_000 };
/** From a message's sending until the friend's homeserver says it is read, at most. */
const WITHIN = 3_000;

const open = async (address, { user, password }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  // Both ask about link previews in the first encrypted room opened.
  await keepLinkPreviewsOff(page);
  if (address === base) await goOnUnverified(page);
  await page.goto(`${address}/#/login/${encodeURIComponent(homeserver)}/`);
  // The dev server's first page can stay blank while it bundles dependencies.
  const name = page.locator('input[name="usernameInput"]');
  await name.waitFor({ timeout: 45_000 }).catch(() => page.reload());
  await name.fill(user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/(home|direct)/, PATIENCE);
  return page;
};
const shows = (page, text) =>
  page
    .getByText(text, { exact: true })
    .last()
    .waitFor({ state: 'visible', ...PATIENCE });

const faults = [];
const pages = {};
try {
  const me = await device(homeserver, account);
  const friend = await device(homeserver, peer);
  pages.friend = await open(v193, peer);
  pages.before = await open(v193, account);

  // Made in v1.9.3, as its Create Chat page does, and joined with the entry
  // in the account's direct chats that accepting the invite writes.
  await pages.friend.goto(`${v193}/#/direct/create/?userId=${encodeURIComponent(me.userId)}`);
  await pages.friend.getByRole('button', { name: 'Create', exact: true }).click(PATIENCE);
  const composer = '[data-editable-name="RoomInput"]';
  await pages.friend.locator(composer).waitFor(PATIENCE);
  const roomId = decodeURIComponent(new URL(pages.friend.url()).hash.split('/')[2].split('?')[0]);
  assert.match(roomId, /^!/, 'the new chat is open in v1.9.3');
  await me.join(roomId);
  await me.setAccountData('m.direct', {
    ...(await me.getAccountData('m.direct').catch(() => ({}))),
    [friend.userId]: [roomId],
  });
  await pages.before.goto(`${v193}/#/direct/${encodeURIComponent(roomId)}`);
  await pages.before.locator(composer).waitFor(PATIENCE);
  // v1.9.3 may encrypt its first messages before it knows of the devices of
  // someone who just joined: they write until one can be read.
  let met = false;
  for (let hello = 0; hello < 6 && !met; hello += 1) {
    /* eslint-disable no-await-in-loop */
    await say(pages.friend, `hello ${hello}`);
    met = await pages.before
      .getByText(`hello ${hello}`, { exact: true })
      .last()
      .waitFor({ timeout: 10_000 })
      .then(
        () => true,
        () => false
      );
    /* eslint-enable no-await-in-loop */
  }
  assert.ok(met, 'v1.9.3 reads what v1.9.3 sends');
  for (let index = 0; index < 4; index += 1) {
    /* eslint-disable no-await-in-loop */
    await say(pages.friend, `from the friend ${index}`);
    await shows(pages.before, `from the friend ${index}`);
    await say(pages.before, `an answer ${index}`);
    await shows(pages.friend, `an answer ${index}`);
    /* eslint-enable no-await-in-loop */
  }
  await pages.before.close();
  await say(pages.friend, 'while nobody reads');

  pages.me = await open(base, account);
  const entry = pages.me.locator(`[data-room-id="${roomId}"]`).first();
  const badge = entry.getByTestId('unread-badge');
  await pages.me.goto(`${base}/#/direct/`);
  await entry.waitFor(PATIENCE);
  await badge.waitFor(PATIENCE);
  const enter = async () => {
    await entry.click();
    await pages.me.getByTestId('timeline').locator('[data-item-id]').last().waitFor(PATIENCE);
    await pages.me.locator(composer).click(PATIENCE);
  };
  await enter();
  // It waits until nobody has typed for a while, as the password just was, and
  // no message under it is read.
  await waitForLinkPreviewsOff(pages.me, { timeout: 30_000 });
  await badge
    .waitFor({ state: 'detached', timeout: 10_000 })
    .catch(() => faults.push('the chat stays unread once opened'));

  const view = await friendsView({ me, friend, roomId });
  const follows = pages.friend.getByLabel('Show users following the conversation');
  const round = async (what) => {
    const before = (await friend.latest(roomId, 1))[0].event_id;
    await say(pages.friend, what);
    const eventId = await eventually(
      async () => {
        const [newest] = await friend.latest(roomId, 1);
        return newest.event_id !== before ? newest.event_id : undefined;
      },
      { every: 30 }
    );
    const sent = performance.now();
    const read = await view.readOf(eventId);
    const took = Math.round(performance.now() - sent);
    console.log(`${what}: ${read ? `read after ${took} ms` : 'never read'}`);
    if (!read) faults.push(`${what}: the open chat was not read`);
    else if (took > WITHIN) faults.push(`${what}: read only after ${took} ms`);
    await badge
      .waitFor({ state: 'detached', timeout: 5_000 })
      .catch(() => faults.push(`${what}: the open chat stays unread`));
    await follows
      .waitFor({ timeout: 10_000 })
      .catch(() => faults.push(`${what}: v1.9.3 shows no reader`));
  };
  for (let index = 0; index < 4; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await round(`to the open chat ${index}`);
  }
  // Left, written to, and opened again.
  await pages.me.goto(`${base}/#/home/`);
  await pages.me.getByTestId('timeline').waitFor({ state: 'detached', ...PATIENCE });
  await say(pages.friend, 'while it is closed');
  await pages.me.goto(`${base}/#/direct/`);
  await badge.waitFor(PATIENCE);
  await enter();
  await badge
    .waitFor({ state: 'detached', timeout: 10_000 })
    .catch(() => faults.push('the chat stays unread once opened again'));
  await round('after it was opened again');
  await view.close();
  assert.deepEqual(faults, []);
  console.log('PASS a direct chat made in v1.9.3 is read at once');
} catch (error) {
  if (faults.length) console.log(faults.join('\n'));
  await Promise.all(
    Object.entries(pages).map(async ([who, page]) => {
      if (page.isClosed()) return;
      console.log(`${who} at ${new URL(page.url()).hash.split('/')[1]}:`);
      console.log((await page.locator('body').innerText()).slice(0, 600));
    })
  );
  throw error;
} finally {
  await browser.close();
}
