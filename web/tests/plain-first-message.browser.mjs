// Writes at once in new rooms and direct chats without encryption, in the real
// app: what is sent reaches the homeserver within seconds, though this account
// made the room a moment ago, and the homeserver is asked no more about it than
// needed. A direct chat and a room are made in the app, a direct chat by
// another device of the account, and one by somebody else who invites it; in
// each one says something, sends a picture and reacts to the first message.
// With DIRAC_TEST_RTC_FOCUS, the address of a JWT service of a LiveKit SFU, a
// call is started at once in one more new direct chat, and its ring must reach
// the homeserver as well. Needs a homeserver and two accounts; see the README.
// MEASURE=1 prints the times and judges none of them.

/* eslint-disable no-await-in-loop, no-restricted-syntax -- one room after another, as a user makes them */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff, png, say } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const measure = !!process.env.MEASURE;
if (!homeserver || accounts.length < 2) {
  console.error('plain-first-message: a homeserver and two accounts are needed');
  process.exit(1);
}

/** How long each thing may take to reach the homeserver. */
const AT_ONCE = 8_000;
const PATIENCE = { timeout: 60_000 };
const RING = /rtc\.notification$/;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const profile = browserName === 'webkit' ? await mkdtemp(join(tmpdir(), 'dirac-pfm-')) : '';
const media = { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] };
const launch = () => {
  if (browserName === 'firefox') return firefox.launch({ headless: true });
  const chrome = { headless: true, ...media };
  return engines[browserName]
    ? chromium.launch(chrome)
    : chromium.launch({ ...chrome, channel: browserName });
};
const browser = browserName === 'webkit' ? undefined : await launch();
const proxy = focus
  ? await startRtcProxy({
      homeserver,
      focus,
      port: Number(process.env.PORT ?? 8096) + 5,
      frontJwt: true,
    })
  : undefined;
const appHomeserver = proxy
  ? `http://127.0.0.1:${Number(process.env.PORT ?? 8096) + 5}`
  : homeserver;

const errors = [];
const consoleLines = [];

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  await keepLinkPreviewsOff(page);
  // The backend in a dedicated worker, whose requests the browser lets the
  // suite see; a shared worker's it does not.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [appHomeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const roomOf = (route) =>
    decodeURIComponent(new URL(route.request().url()).pathname.match(/\/rooms\/([^/]+)\//)[1]);
  // Every event the app sends, with when the homeserver had taken it.
  const sends = [];
  await context.route(
    (url) => /\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/[^/]+\/[^/]+$/.test(url.pathname),
    async (route) => {
      const type = new URL(route.request().url()).pathname.match(/\/send\/([^/]+)\//)[1];
      const response = await route.fetch();
      sends.push({
        roomId: roomOf(route),
        type: decodeURIComponent(type),
        body: route.request().postData() ?? '',
        at: Date.now(),
        ok: response.ok(),
      });
      await route.fulfill({ response });
    }
  );
  // What the homeserver is asked about a room's state before that.
  const asked = [];
  await context.route(
    (url) => /\/rooms\/[^/]+\/(state(\/m\.room\.encryption\/?)?|event\/[^/]+)$/.test(url.pathname),
    async (route) => {
      if (route.request().method() === 'GET') {
        const what = new URL(route.request().url()).pathname.split('/rooms/')[1].split('/')[1];
        asked.push({ roomId: roomOf(route), what });
      }
      await route.fallback();
    }
  );
  let madeAt = 0;
  await context.route(
    (url) => url.pathname.endsWith('/createRoom'),
    async (route) => {
      const response = await route.fetch();
      madeAt = Date.now();
      await route.fulfill({ response });
    }
  );

  await page.goto(`${base}/#/login/${encodeURIComponent(appHomeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);

  const composer = page.locator('[data-editable-name="RoomInput"]');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const openedRoom = () => decodeURIComponent(page.url().match(/(![^/]+)/)?.[1] ?? '');
  const encryptionOff = async () => {
    const encryption = page.getByRole('switch', { name: 'Encrypt the messages' });
    if ((await encryption.getAttribute('aria-checked')) === 'true') await encryption.click();
    assert.equal(await encryption.getAttribute('aria-checked'), 'false');
  };
  const openFromList = async (roomId) => {
    await page.getByTestId('home-tab').click(PATIENCE);
    await page.locator(`[data-room-id="${roomId}"]`).first().click(PATIENCE);
  };
  const newChat = async () => {
    // The app opens the chat there is with somebody instead of making another.
    await page.goto(`${base}/#/home/new-chat/`);
    await page.getByRole('combobox').fill(friend.userId);
    await page.getByRole('option').filter({ hasText: friend.userId }).first().click(PATIENCE);
    await encryptionOff();
    const before = madeAt;
    await button('Start chat').click();
    await eventually(() => madeAt !== before, PATIENCE);
    await composer.waitFor(PATIENCE);
    return openedRoom();
  };

  const results = [];
  const slow = [];
  /** Waits until the homeserver has what `is` tells, and notes how long it
   * took since `from`, and what the page said of it meanwhile. */
  const arrives = async (into, name, roomId, from, is) => {
    const said = new Set();
    const line = page.locator('[data-send-state]');
    const there = await eventually(
      async () => {
        (await line.allInnerTexts().catch(() => [])).forEach((text) => said.add(text));
        return sends.find((sent) => sent.roomId === roomId && sent.ok && is(sent));
      },
      { ...PATIENCE, every: 100 }
    ).catch(() => undefined);
    // eslint-disable-next-line no-param-reassign
    into[name] = there ? there.at - from : 'never';
    // eslint-disable-next-line no-param-reassign
    if (said.size > 0) into.said = [...(into.said ?? []), ...said];
    if (!there || there.at - from > AT_ONCE) slow.push(`${into.room}: ${name} ${into[name]}`);
  };

  const writeAtOnce = async (room, roomId, made) => {
    await composer.waitFor(PATIENCE);
    const words = `first words ${Date.now().toString(36)}`;
    const result = { room, age: Date.now() - made };
    await say(page, words);
    const saidAt = Date.now();
    const chooser = page.waitForEvent('filechooser');
    await button('Attach').click();
    await (
      await chooser
    ).setFiles({ name: 'dock.png', mimeType: 'image/png', buffer: png(64, [30, 90, 160]) });
    await page.getByText('dock.png').first().waitFor(PATIENCE);
    await composer.click();
    await page.keyboard.press('Enter');
    const pictureAt = Date.now();
    await arrives(result, 'text', roomId, saidAt, ({ body }) => body.includes(words));
    await arrives(result, 'picture', roomId, pictureAt, ({ body }) => body.includes('m.image'));
    const row = page.getByTestId('timeline').getByText(words, { exact: true });
    await row.click({ button: 'right', ...PATIENCE });
    const reactedAt = Date.now();
    // The last is the menu's: the row's own bar lies under it.
    await page
      .getByRole('button', { name: /^React with / })
      .last()
      .click(PATIENCE);
    await arrives(result, 'reaction', roomId, reactedAt, ({ type }) => type === 'm.reaction');
    result.asked = asked.filter((each) => each.roomId === roomId).map(({ what }) => what);
    result.clear = sends.every(
      (sent) => sent.roomId !== roomId || sent.type !== 'm.room.encrypted'
    );
    assert.ok(result.clear, `${room}: went encrypted in a room without encryption`);
    results.push(result);
    console.log(JSON.stringify(result));
  };

  await writeAtOnce('a direct chat made in the app', await newChat(), madeAt);

  await page.getByTestId('home-tab').click(PATIENCE);
  await button('Add a room').click(PATIENCE);
  await page.getByText('Create Room', { exact: true }).first().click(PATIENCE);
  await page.getByLabel('Name', { exact: true }).fill(`Open ${Date.now().toString(36)}`);
  await encryptionOff();
  // The chat before stays in the address until the new room opens.
  const last = openedRoom();
  await button('Create room').click();
  await eventually(() => openedRoom() !== last, PATIENCE);
  await composer.waitFor(PATIENCE);
  await writeAtOnce('a room made in the app', openedRoom(), madeAt);

  const chat = { is_direct: true, preset: 'trusted_private_chat' };
  {
    const roomId = await me.createRoom({ ...chat, invite: [friend.userId] });
    const made = Date.now();
    await openFromList(roomId);
    await writeAtOnce('a direct chat made by another device', roomId, made);
  }
  {
    const roomId = await friend.createRoom({ ...chat, invite: [me.userId] });
    const made = Date.now();
    await me.join(roomId);
    await openFromList(roomId);
    await writeAtOnce('a direct chat of somebody else', roomId, made);
  }

  if (focus) {
    const roomId = await me.createRoom({
      ...chat,
      invite: [friend.userId],
      power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
    });
    const made = Date.now();
    await openFromList(roomId);
    const result = { room: 'a call in a direct chat made by another device' };
    await page.getByTestId('room-call').click(PATIENCE);
    result.age = Date.now() - made;
    const from = Date.now();
    await arrives(result, 'ring', roomId, from, ({ type }) => RING.test(type));
    results.push(result);
    console.log(JSON.stringify(result));
  }

  if (!measure) assert.deepEqual(slow, [], 'took too long to reach the homeserver');
  for (const each of new Set(sends.map(({ roomId }) => roomId))) {
    await me.post(`/rooms/${encodeURIComponent(each)}/leave`, {});
  }
};

const context =
  browserName === 'webkit'
    ? await webkit.launchPersistentContext(profile, { headless: true, serviceWorkers: 'block' })
    : await browser.newContext({ serviceWorkers: 'block' });
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
try {
  await run(context, page);
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(consoleLines.slice(-30).join('\n'));
  throw error;
} finally {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  await context.close();
  await browser?.close();
  await proxy?.close?.();
  if (profile) await rm(profile, { recursive: true, force: true });
}
