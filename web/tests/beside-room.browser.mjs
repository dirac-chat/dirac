// The mentions and the pinned messages beside a room in the real app against
// a real homeserver. The mentions of an encrypted room come from this
// device's index, down to the oldest and without a request; what is pinned
// or unpinned shows at once while the homeserver is behind a proxy that
// refuses it, first for now and then for good. It needs what the `app` suite
// needs, with two accounts; see the README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';
import { closeSettings, openRoomSettings } from './support/openSettings.mjs';
import { apart } from './support/pressTwice.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, peer] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || !account || !peer) {
  console.log('skipped: this suite needs a homeserver and two test accounts');
  process.exit(0);
}

const PATIENCE = { timeout: 60_000 };
/** Well under the time after which the backend tries again. */
const AT_ONCE = { timeout: 5_000 };
const MESSAGES = 160;
/** Those that mention the user; the timeline opens with fewer than there are. */
const MENTIONS = [3, 80, 158];

const me = await device(homeserver, account);
const friend = await device(homeserver, peer);
const roomPath = (room) => `/rooms/${encodeURIComponent(room)}`;

const mention = (text) => ({
  msgtype: 'm.text',
  body: text,
  'm.mentions': { user_ids: [me.userId] },
});
const vault = await friend.createRoom({
  name: 'Vault',
  preset: 'public_chat',
  initial_state: [
    { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
  ],
});
await me.join(vault);
const mentioned = [];
for (let i = 1; i <= MESSAGES; i += 1) {
  // eslint-disable-next-line no-await-in-loop
  if (!MENTIONS.includes(i)) await friend.send(vault, `Vault note ${i}`);
  else {
    mentioned.unshift(
      // eslint-disable-next-line no-await-in-loop
      await friend.sendEvent(vault, 'm.room.message', mention(`Vault note ${i}`))
    );
  }
}
const pier = await friend.createRoom({
  name: 'Pier',
  preset: 'public_chat',
  power_level_content_override: { events: { 'm.room.pinned_events': 0 } },
});
await me.join(pier);
const first = await friend.send(pier, 'High tide is at noon');
const second = await friend.send(pier, 'The survey is back');
await friend.setState(pier, 'm.room.pinned_events', '', { pinned: [first] });

/** What the homeserver says to a change of the pins, if not its own word. */
let refusal;
/** How often it did. */
let refusals = 0;
/** Pages of a room's history, and searches, asked of the homeserver. */
const looked = [];
const proxy = await matrixProxy(homeserver, async (method, url) => {
  const path = decodeURIComponent(url.pathname);
  if (/\/messages$|\/search$|\/relations\//.test(path)) looked.push(path);
  if (method !== 'PUT' || !path.includes('/m.room.pinned_events') || !refusal) return undefined;
  refusals += 1;
  return refusal;
});

const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const errors = [];
let page;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  const button = (name) => page.getByRole('button', { name, exact: true });
  const openRoom = async (room, name) => {
    await page.locator(`[data-room-id="${room}"]`).first().click(PATIENCE);
    await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
  };
  const timeline = page.getByTestId('timeline');
  const listOf = (name) => page.getByRole('complementary', { name });
  const rowsOf = (list) =>
    list
      .locator('[data-beside-row]')
      .evaluateAll((rows) => rows.map((row) => row.dataset.besideRow));
  const lists = async (list, expected, patience = PATIENCE) => {
    let rows;
    await eventually(async () => {
      rows = await rowsOf(list);
      return JSON.stringify(rows) === JSON.stringify(expected);
    }, patience).catch(() => assert.deepEqual(rows, expected));
  };

  // The encrypted room is picked for the index, with all of its history.
  await openRoom(vault, 'Vault');
  const settings = await openRoomSettings(page, 'Media & Search', PATIENCE);
  await button('Fetch older messages for the index').click(PATIENCE);
  await settings
    .getByText(new RegExp(`^${MESSAGES} messages\\b.*\\. Finished fetching message history\\.$`))
    .waitFor(PATIENCE);
  // The index has asked for its last page.
  let asked = -1;
  await eventually(
    () => {
      const before = asked;
      asked = looked.length;
      return asked === before;
    },
    { ...PATIENCE, every: 2_000 }
  );
  await closeSettings(page, PATIENCE);

  // Its mentions are there down to the oldest, and the homeserver is asked
  // for none of it.
  const mentions = listOf('Recent Mentions');
  looked.length = 0;
  await button('Recent mentions').click();
  await lists(mentions, mentioned);
  await mentions.getByText('Back to the start of the room').waitFor(PATIENCE);
  await mentions.getByText(`Vault note ${MENTIONS[0]}`, { exact: true }).waitFor(PATIENCE);
  assert.equal(await mentions.getByText('This message could not be loaded.').count(), 0);
  assert.equal(await mentions.getByRole('button', { name: /^Search/ }).count(), 0);
  assert.deepEqual(looked, [], 'the homeserver was asked');
  // One that comes is told, and the oldest is opened where it stands.
  const late = await friend.sendEvent(vault, 'm.room.message', mention('And one more'));
  await button('1 new mention').click(PATIENCE);
  await lists(mentions, [late, ...mentioned]);
  await mentions.getByText(`Vault note ${MENTIONS[0]}`, { exact: true }).click();
  await timeline.getByText(`Vault note ${MENTIONS[0]}`, { exact: true }).waitFor(PATIENCE);
  await lists(mentions, [late, ...mentioned]);

  // Pinned while the homeserver is out of order for a while: it shows at once.
  await openRoom(pier, 'Pier');
  await button('Pinned messages, 1').click(PATIENCE);
  const pins = listOf('Pinned Messages');
  await lists(pins, [first]);
  const pinsThere = async () =>
    (await me.get(`${roomPath(pier)}/state/m.room.pinned_events/`)).pinned;
  const refusedAgain = async () => {
    const before = refusals;
    await eventually(() => refusals > before, PATIENCE);
  };
  refusal = { status: 502, body: {} };
  const message = timeline.locator('[data-item-id]').filter({ hasText: 'The survey is back' });
  await message.hover({ position: { x: 40, y: 4 } });
  await message.getByRole('button', { name: 'Message options' }).click();
  await button('Pin Message').click();
  await lists(pins, [second, first], AT_ONCE);
  await button('Pinned messages, 2').waitFor(AT_ONCE);
  // So does one unpinned, and neither comes back while it is tried again.
  const unpin = async (id) => {
    // Nobody answers to a list that has just moved at once.
    await apart(page);
    await pins
      .locator(`[data-beside-row="${id}"]`)
      .getByRole('button', { name: /^Unpin / })
      .click();
  };
  await unpin(first);
  await lists(pins, [second], AT_ONCE);
  await page.evaluate(() => {
    const seen = new Set();
    Reflect.set(window, 'pinsSeen', seen);
    const look = () => {
      const rows = [...document.querySelectorAll('[data-beside-row]')];
      seen.add(rows.map((row) => row.getAttribute('data-beside-row')).join());
      requestAnimationFrame(look);
    };
    look();
  });
  await refusedAgain();
  assert.deepEqual(await pinsThere(), [first]);
  refusal = undefined;
  await eventually(async () => JSON.stringify(await pinsThere()) === JSON.stringify([second]), {
    ...PATIENCE,
  });
  // Sync has brought it.
  await page.waitForTimeout(2_000);
  assert.deepEqual(await page.evaluate(() => [...Reflect.get(window, 'pinsSeen')]), [second]);
  const words = /not unpin/i;
  assert.equal(await page.getByText(words).count(), 0, 'nothing was refused for good');

  // Refused for good: it is back, and that is said once.
  refusal = { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Not you' } };
  await unpin(second);
  await pins.getByText(/^The message was not unpinned: ./).waitFor(PATIENCE);
  await lists(pins, [second]);
  assert.equal(await page.getByText(words).count(), 1, 'it is said once');
  await button('Pinned messages, 1').waitFor();
  refusal = undefined;
  await pins.getByRole('button', { name: 'Retry', exact: true }).click();
  await pins.getByText('No pinned messages', { exact: true }).waitFor(PATIENCE);
  await eventually(async () => (await pinsThere()).length === 0, PATIENCE);
  assert.equal(await page.getByText(words).count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS mentions from the index, and pins that show at once');
} catch (error) {
  console.error(
    'PAGE',
    (await page?.evaluate(() => document.body.innerText).catch(() => '')) ?? ''
  );
  console.error('ERRORS', JSON.stringify(errors), 'LOOKED', JSON.stringify(looked.slice(-10)));
  throw error;
} finally {
  await browser.close();
  proxy.close();
}
process.exit(0);
