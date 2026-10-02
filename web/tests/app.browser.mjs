// Drives the real app against a real homeserver: the parts that have moved to
// the backend. Like the `backend` suite it needs a homeserver and accounts;
// see the README.

import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { chromium, firefox, webkit } from 'playwright-core';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

/**
 * A second device of a test account, talking to the homeserver directly. It
 * does what other people and other devices would do, so the app can be
 * watched reacting to it.
 */
const device = async ({ user, password }) => {
  const call = async (method, path, body, token) => {
    const response = await fetch(`${homeserver}/_matrix/client/v3${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`);
    return json;
  };
  const session = await call('POST', '/login', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user },
    password,
  });
  const token = session.access_token;
  const userId = session.user_id;
  const room = (roomId) => encodeURIComponent(roomId);
  let txn = 0;
  return {
    userId,
    server: userId.split(':').slice(1).join(':'),
    createRoom: async (request) => (await call('POST', '/createRoom', request, token)).room_id,
    join: (roomId) => call('POST', `/join/${room(roomId)}`, {}, token),
    setState: (roomId, type, stateKey, content) =>
      call(
        'PUT',
        `/rooms/${room(roomId)}/state/${type}/${encodeURIComponent(stateKey)}`,
        content,
        token
      ),
    send: (roomId, body) => {
      txn += 1;
      return call(
        'PUT',
        `/rooms/${room(roomId)}/send/m.room.message/test-${Date.now()}-${txn}`,
        { msgtype: 'm.text', body },
        token
      );
    },
    setAccountData: (type, content) =>
      call('PUT', `/user/${encodeURIComponent(userId)}/account_data/${type}`, content, token),
    /** Uploads an image and returns its `mxc://` address. */
    upload: async (bytes) => {
      const response = await fetch(`${homeserver}/_matrix/media/v3/upload?filename=avatar.png`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png', Authorization: `Bearer ${token}` },
        body: bytes,
      });
      const json = await response.json();
      if (!response.ok) throw new Error(`upload: ${JSON.stringify(json)}`);
      return json.content_uri;
    },
  };
};

/** A plain square PNG, as an avatar to upload. */
const png = (size, [red, green, blue]) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8 + body.length);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 4 + body.length);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3)]);
  for (let x = 0; x < size; x += 1) line.set([red, green, blue], 1 + x * 3);
  const pixels = Buffer.concat(Array.from({ length: size }, () => line));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const fillLogin = async (page, user, password) => {
  await page.locator('input[name="usernameInput"]').fill(user);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
};

const errors = [];
const consoleLines = [];

/** The row of a room in whichever room list is showing. */
const row = (page, roomId) => page.locator(`[data-room-id="${roomId}"]`);

const run = async (context, page) => {
  // With no account, the app opens on the login page of the default
  // homeserver, which the backend looks up.
  await page.goto(`${base}/`);
  await page.waitForURL((url) => `${url.href}/`.startsWith(loginUrl));
  await page.locator('input[name="usernameInput"]').waitFor();

  // A wrong password is reported, and the form stays usable.
  await fillLogin(page, accounts[0].user, 'not the password');
  await page.getByText('Invalid Username or Password.').waitFor();

  // Rooms the account already has are all there after the first sync, each
  // under its own name.
  const me = await device(accounts[0]);
  const friend = await device(accounts[1]);
  const existing = [];
  for (const name of ['General', 'Release planning', 'Design review', 'Android builds', 'Random']) {
    existing.push([await me.createRoom({ name, preset: 'public_chat' }), name]);
  }

  // The right password opens the client on the home list.
  await fillLogin(page, accounts[0].user, accounts[0].password);
  for (const [roomId, name] of existing) {
    await row(page, roomId).getByText(name, { exact: true }).waitFor(PATIENCE);
  }
  assert.match(page.url(), /#\/home\//);

  // Rooms made on another device show up without a reload: a room in the
  // home list, a space in the sidebar, and a direct chat under its tab.
  const lounge = await me.createRoom({ name: 'Lounge', preset: 'public_chat' });
  await row(page, lounge).getByText('Lounge').waitFor(PATIENCE);

  const space = await me.createRoom({ name: 'Workshop', creation_content: { type: 'm.space' } });
  const bench = await me.createRoom({ name: 'Bench' });
  await me.setState(space, 'm.space.child', bench, { via: [me.server] });
  const spaceTab = page.locator(`button[data-id="${space}"]`);
  await spaceTab.waitFor(PATIENCE);
  // A room that belongs to a space is not in the home list.
  await row(page, bench).waitFor({ state: 'detached', ...PATIENCE });

  // The space gets a picture, and the sidebar loads it. Media needs the
  // account's token, which the page never has: the request goes out plain
  // and the service worker authorizes it.
  const picture = await me.upload(png(96, [40, 120, 200]));
  await me.setState(space, 'm.room.avatar', '', { url: picture });
  const loaded = spaceTab.locator('img[data-image-loaded="true"]');
  await loaded.waitFor(PATIENCE);
  assert.ok(await loaded.evaluate((img) => img.naturalWidth > 0));

  const chat = await me.createRoom({ is_direct: true, invite: [friend.userId] });
  await friend.join(chat);
  await me.setAccountData('m.direct', { [friend.userId]: [chat] });
  await row(page, chat).waitFor({ state: 'detached', ...PATIENCE });

  // A message from someone else marks the room unread; reading it from the
  // row's menu clears that again.
  await friend.join(lounge);
  await friend.send(lounge, 'anyone here?');
  await page.locator(`[data-room-id="${lounge}"][data-highlight="true"]`).waitFor(PATIENCE);
  await row(page, lounge).hover();
  await row(page, lounge).getByRole('button', { name: 'Room options' }).click();
  await page.getByRole('button', { name: 'Mark as Read' }).click();
  await page.locator(`[data-room-id="${lounge}"][data-highlight="false"]`).waitFor(PATIENCE);

  // A rename shows in the list as it happens.
  await me.setState(lounge, 'm.room.name', '', { name: 'Lounge, renamed' });
  await row(page, lounge).getByText('Lounge, renamed').waitFor(PATIENCE);

  // Opening a room keeps the list and shows which room is open.
  await row(page, lounge).getByText('Lounge, renamed').click();
  await page.getByTestId('room-title').getByText('Lounge, renamed').waitFor();
  assert.match(page.url(), /#\/home\//);

  // The space lists its room, and the direct tab the direct chat.
  await spaceTab.click();
  await row(page, bench).getByText('Bench').waitFor(PATIENCE);
  await page.goto(`${base}/#/direct/`);
  await row(page, chat).waitFor(PATIENCE);

  // A reload restores the session without a login, with the lists in place.
  await page.goto(`${base}/#/home/`);
  await page.reload();
  await row(page, lounge).getByText('Lounge, renamed').waitFor(PATIENCE);

  // The login page sends a logged-in user back to the client.
  await page.goto(loginUrl);
  await page.waitForURL(/#\/home\//);

  // A second tab is logged in as well.
  const second = await context.newPage();
  await second.goto(`${base}/`);
  await row(second, lounge).waitFor(PATIENCE);
  await second.close();

  // Logging out returns to the login page, and the session is gone for good.
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Logout', exact: true }).click();
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.waitForURL(/#\/login\//);

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({ browser: browserName, login: true, lists: true, restore: true, logout: true })
  );
  await context.close();
} finally {
  await browser.close();
}
