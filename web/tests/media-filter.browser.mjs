// Drives media filtering in the real app against a real homeserver, with two
// (later three) browsers as devices of one account: spoilers, hiding one
// picture, hiding everything a user posts, blocking media in a room, and how
// the lists of hidden users and blocked rooms follow the account from one
// device to the other, also across a restart that comes before the sync. It
// needs what the `app` suite needs, and two accounts.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const engine = engines[browserName] ?? chromium;
const launchOptions = engines[browserName]
  ? { headless: true }
  : { channel: browserName, headless: true };
const browser = await engine.launch(launchOptions);

const loginUrl = (server) => `${base}/#/login/${encodeURIComponent(server)}/`;
const PATIENCE = { timeout: 60_000 };
const HIDDEN_MEDIA = 'chat.dirac.hidden_media';
const SPOILER = 'page.codeberg.everypizza.msc4193.spoiler';
/** How long a device is given to show a change it should not take. */
const QUIET = 6_000;

const pages = [];
const contexts = [];
const errors = [];
const consoleLines = [];

/**
 * A browser of its own: one more device of the account once it logs in. With
 * `profileDir`, a browser on that profile, which keeps what the app stored
 * after it is closed, so it can be started again.
 */
const newDevice = async (name, init, profileDir, server = homeserver) => {
  const context = profileDir
    ? await engine.launchPersistentContext(profileDir, launchOptions)
    : await browser.newContext();
  contexts.push(context);
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [server],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  if (init) await context.addInitScript(init.script, init.arg);
  const page = context.pages()[0] ?? (await context.newPage());
  // Each device after the first signs in unverified.
  await goOnUnverified(page);
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  page.on('console', (message) =>
    consoleLines.push(`${name} ${message.type()}: ${message.text()}`)
  );
  pages.push({ name, page });
  return page;
};

const login = async (page, account, server = homeserver) => {
  await page.goto(loginUrl(server));
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.getByTestId('account-tab').waitFor(PATIENCE);
};

/**
 * The homeserver behind a proxy that can hold sync requests back, as a slow
 * link would, and drop the writes of the lists, as a link that fails would. A browser's own request routing does not see the requests of
 * the app's shared worker, so a device that should have a slow link logs in
 * through this. It hides the homeserver's `.well-known`, which would send the
 * device around it.
 */
const slowLink = async () => {
  const state = { holdMs: 0, held: 0, dropWrites: false, dropped: 0 };
  const open = new Set();
  const proxy = http.createServer((request, response) => {
    const url = new URL(request.url, homeserver);
    if (url.pathname.startsWith('/.well-known/')) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"errcode":"M_NOT_FOUND"}');
      return;
    }
    if (state.dropWrites && request.method === 'PUT' && url.pathname.endsWith(HIDDEN_MEDIA)) {
      state.dropped += 1;
      request.destroy();
      return;
    }
    let gone = false;
    response.on('close', () => {
      gone = true;
    });
    const forward = () => {
      // A request held back may have been given up meanwhile.
      if (gone) return;
      const upstream = http.request(
        url,
        {
          method: request.method,
          headers: { ...request.headers, host: url.host },
          agent: false,
        },
        (answer) => {
          response.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(response);
        }
      );
      open.add(upstream);
      upstream.on('close', () => open.delete(upstream));
      upstream.on('error', () => response.destroy());
      // A browser that goes away mid-request leaves nothing open behind it.
      response.on('close', () => upstream.destroy());
      request.pipe(upstream);
    };
    if (state.holdMs > 0 && url.pathname.endsWith('/sync')) {
      state.held += 1;
      setTimeout(forward, state.holdMs);
    } else forward();
  });
  await /** @type {Promise<void>} */ (
    new Promise((resolve) => {
      proxy.listen(0, '127.0.0.1', resolve);
    })
  );
  return {
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (proxy.address()).port}`,
    state,
    close: () => {
      open.forEach((upstream) => upstream.destroy());
      proxy.closeAllConnections();
      proxy.close();
    },
  };
};

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // A room where a friend has posted a picture, a picture marked as a
  // spoiler, and a line of text.
  const gallery = await me.createRoom({ name: 'Gallery', preset: 'public_chat' });
  await friend.join(gallery);
  const postPicture = async (body, color, extra = {}) =>
    friend.sendEvent(gallery, 'm.room.message', {
      msgtype: 'm.image',
      body,
      url: await friend.upload(png(64, color)),
      info: { w: 64, h: 64, mimetype: 'image/png', size: 300 },
      ...extra,
    });
  const harbor = await postPicture('harbor.png', [30, 90, 160]);
  // A line between the pictures keeps each in a message of its own: one
  // right after the other, they would show side by side in one.
  const words = await friend.send(gallery, 'look at these');
  const twist = await postPicture('plot-twist.png', [160, 30, 90], {
    [SPOILER]: true,
    [`${SPOILER}.reason`]: 'the ending',
  });
  const secret = await friend.sendEvent(gallery, 'm.room.message', {
    msgtype: 'm.text',
    body: 'who did it? [Spoiler](the ending): the gardener',
    format: 'org.matrix.custom.html',
    formatted_body: 'who did it? <span data-mx-spoiler="the ending">the gardener</span>',
  });

  const lists = async () => {
    const content = await me.getAccountData(HIDDEN_MEDIA).catch(() => undefined);
    return { users: content?.user_ids ?? [], rooms: content?.room_ids ?? [] };
  };

  const row = (page, eventId) =>
    page.getByTestId('timeline').locator(`[data-message-id="${eventId}"]`);
  const chip = (page, eventId, label) => row(page, eventId).getByText(label, { exact: true });
  const picture = (page, eventId) => row(page, eventId).locator('img[alt$=".png"]');
  const shows = (page, eventId) =>
    picture(page, eventId)
      .evaluate((img) => img.complete && img.naturalWidth > 0)
      .catch(() => false);
  const viewButton = (page, eventId) =>
    row(page, eventId).getByRole('button', { name: 'View', exact: true });
  const openGallery = async (page) => {
    await page.locator(`[data-room-id="${gallery}"]`).getByText('Gallery', { exact: true }).click();
    await row(page, words).waitFor(PATIENCE);
  };
  const messageMenu = async (page, eventId, item) => {
    await row(page, eventId).hover();
    await row(page, eventId).getByRole('button', { name: 'Message options' }).click();
    await page.getByRole('button', { name: item, exact: true }).click();
  };
  const roomMenu = async (page, item) => {
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('button', { name: item, exact: true }).click();
  };
  const openHiddenMediaSettings = async (page) => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Account', exact: true }).click();
    await page.getByRole('tab', { name: 'Hidden Media Users' }).click();
  };
  const syncSwitch = (page) =>
    page
      .getByText('Sync Across Devices', { exact: true })
      .locator('xpath=../..')
      .getByRole('switch');
  const closeSettings = async (page) => {
    await page.keyboard.press('Escape');
    await page.getByTestId('timeline').waitFor(PATIENCE);
  };

  // The first device opens the room. The plain picture shows.
  const first = await newDevice('first');
  await login(first, accounts[0]);
  await openGallery(first);
  await eventually(() => shows(first, harbor), PATIENCE);
  assert.equal(await chip(first, harbor, 'Hidden').count(), 0);

  // The spoiler is covered and says so; a click shows it, and it can be
  // covered again.
  await chip(first, twist, 'Spoiler').waitFor(PATIENCE);
  await chip(first, twist, 'Spoiler').click();
  await chip(first, twist, 'Spoiler').waitFor({ state: 'detached' });
  await eventually(() => shows(first, twist), PATIENCE);
  await picture(first, twist).hover();
  await row(first, twist).getByRole('button', { name: 'Re-hide', exact: true }).click();
  await chip(first, twist, 'Spoiler').waitFor();

  // A spoiler in the text is covered until it is clicked.
  const spoilerText = row(first, secret).locator('span[data-mx-spoiler]');
  await spoilerText.waitFor(PATIENCE);
  assert.equal(await spoilerText.getAttribute('aria-pressed'), 'true');
  assert.equal(await spoilerText.innerText(), 'the gardener');
  await spoilerText.click();
  await eventually(
    async () => (await spoilerText.getAttribute('aria-pressed')) === 'false',
    PATIENCE
  );

  // One picture is hidden by hand from its corner, and shown again from its
  // cover. Then hidden again from the message's menu.
  await picture(first, harbor).hover();
  await row(first, harbor).getByRole('button', { name: 'Hide', exact: true }).click();
  await chip(first, harbor, 'Hidden').waitFor();
  await chip(first, harbor, 'Hidden').click();
  await chip(first, harbor, 'Hidden').waitFor({ state: 'detached' });
  await eventually(() => shows(first, harbor), PATIENCE);
  await messageMenu(first, harbor, 'Hide');
  await chip(first, harbor, 'Hidden').waitFor();

  // A second device of the account: a picture hidden by hand on the first
  // stays hidden there only, and so does a spoiler shown there.
  const second = await newDevice('second');
  await login(second, accounts[0]);
  await openGallery(second);
  await eventually(() => shows(second, harbor), PATIENCE);
  assert.equal(await chip(second, harbor, 'Hidden').count(), 0);
  await chip(second, twist, 'Spoiler').waitFor(PATIENCE);
  await chip(first, harbor, 'Hidden').waitFor();
  await messageMenu(first, harbor, 'Unhide');
  await chip(first, harbor, 'Hidden').waitFor({ state: 'detached' });
  assert.deepEqual((await lists()).users, []);

  // Everything the friend posts is filtered from the first device: their
  // pictures are covered as "Filtered", the account keeps the list, and the
  // second device follows while it is open.
  await messageMenu(first, words, "Hide User's Media");
  await chip(first, harbor, 'Filtered').waitFor(PATIENCE);
  await eventually(async () => (await lists()).users.includes(friend.userId), PATIENCE);
  await chip(second, harbor, 'Filtered').waitFor(PATIENCE);
  // The spoiler still says it is a spoiler: the poster's word comes first.
  await chip(second, twist, 'Spoiler').waitFor();
  // A picture posted now is filtered on arrival.
  const boat = await postPicture('boat.png', [90, 160, 30]);
  await chip(second, boat, 'Filtered').waitFor(PATIENCE);
  await chip(first, boat, 'Filtered').waitFor(PATIENCE);
  // Showing one filtered picture is this device's business.
  await chip(second, boat, 'Filtered').click();
  await eventually(() => shows(second, boat), PATIENCE);
  await picture(second, boat).hover();
  await row(second, boat).getByRole('button', { name: 'Re-hide', exact: true }).waitFor();
  await sleep(1000);
  await chip(first, boat, 'Filtered').waitFor();

  // The second device's settings list the friend, with the switch that
  // shares the list on; removing the friend there reaches the first device.
  await openHiddenMediaSettings(second);
  await second.getByRole('button', { name: friend.userId }).waitFor(PATIENCE);
  assert.equal(await syncSwitch(second).getAttribute('aria-checked'), 'true');
  await second.getByRole('button', { name: friend.userId }).click();
  await second.getByRole('button', { name: friend.userId }).waitFor({ state: 'detached' });
  await eventually(async () => !(await lists()).users.includes(friend.userId), PATIENCE);
  await chip(first, harbor, 'Filtered').waitFor({ state: 'detached', ...PATIENCE });
  await eventually(() => shows(first, harbor), PATIENCE);
  await closeSettings(second);

  // The same filter from the friend's profile, opened from their avatar.
  const profileMenu = async (page, item) => {
    await page
      .getByTestId('timeline')
      .locator(`button[data-user-id="${friend.userId}"]`)
      .filter({ has: page.locator('svg, img') })
      .first()
      .click();
    const profile = page.getByTestId('user-profile');
    await profile.getByRole('button', { name: 'User options' }).click();
    await page
      .getByRole('menuitem', { name: item, exact: true })
      .or(page.getByRole('button', { name: item, exact: true }))
      .first()
      .click();
    await page.keyboard.press('Escape');
    await profile.waitFor({ state: 'detached' });
    // Focus goes back to the avatar, which some browsers scroll into view;
    // back to the newest messages, where the next pictures arrive.
    const latest = page.getByText('Jump to Latest', { exact: true });
    await latest.waitFor({ timeout: 2000 }).then(
      () => latest.click(),
      () => undefined
    );
  };
  await profileMenu(first, "Hide User's Media");
  await chip(first, harbor, 'Filtered').waitFor(PATIENCE);
  await eventually(async () => (await lists()).users.includes(friend.userId), PATIENCE);
  await chip(second, harbor, 'Filtered').waitFor(PATIENCE);
  await profileMenu(first, "Unhide User's Media");
  await chip(first, harbor, 'Filtered').waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => !(await lists()).users.includes(friend.userId), PATIENCE);
  await chip(second, harbor, 'Filtered').waitFor({ state: 'detached', ...PATIENCE });

  // Media is blocked in the room from the first device: what had loaded is
  // put behind "View" again, and a new picture is not fetched at all. The
  // second device follows.
  await roomMenu(first, 'Block Media');
  await eventually(async () => (await lists()).rooms.includes(gallery), PATIENCE);
  await viewButton(first, harbor).waitFor(PATIENCE);
  const lighthouse = await postPicture('lighthouse.png', [200, 200, 40]);
  await viewButton(first, lighthouse).waitFor(PATIENCE);
  assert.equal(await picture(first, lighthouse).count(), 0);
  await viewButton(second, lighthouse).waitFor(PATIENCE);
  assert.equal(await picture(second, lighthouse).count(), 0);
  // "View" loads one picture anyway.
  await viewButton(second, lighthouse).click();
  await eventually(() => shows(second, lighthouse), PATIENCE);

  // The second device stops sharing its lists and keeps what it has. Media
  // allowed again on the first device then reaches the account, but not the
  // second device.
  await openHiddenMediaSettings(second);
  await syncSwitch(second).click();
  await second.getByRole('button', { name: 'Keep current lists', exact: true }).click();
  await eventually(
    async () => (await syncSwitch(second).getAttribute('aria-checked')) === 'false',
    PATIENCE
  );
  await closeSettings(second);
  await roomMenu(first, 'Allow Media');
  await eventually(async () => !(await lists()).rooms.includes(gallery), PATIENCE);
  await eventually(() => shows(first, lighthouse), PATIENCE);
  const tower = await postPicture('tower.png', [40, 40, 200]);
  await eventually(() => shows(first, tower), PATIENCE);
  await viewButton(second, tower).waitFor(PATIENCE);
  await sleep(QUIET);
  assert.equal(await picture(second, tower).count(), 0);

  // Turned back on, the switch asks which lists win, since the two differ;
  // taking the account's allows the room's media again.
  await openHiddenMediaSettings(second);
  await syncSwitch(second).click();
  await second.getByText('Sync hidden media lists?').waitFor(PATIENCE);
  await second.getByRole('button', { name: 'Use account lists', exact: true }).click();
  await eventually(
    async () => (await syncSwitch(second).getAttribute('aria-checked')) === 'true',
    PATIENCE
  );
  await closeSettings(second);
  await eventually(() => shows(second, tower), PATIENCE);

  // A third device that has its own list from before asks at once which
  // lists to follow; keeping its own replaces the account's, everywhere.
  const stranger = '@quiet-poster:example.test';
  const third = await newDevice('third', {
    script: ([key, value]) => {
      if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, value);
    },
    arg: [`hiddenMedia${me.userId}`, JSON.stringify([`user:${stranger}`])],
  });
  await login(third, accounts[0]);
  await third.getByText('Sync hidden media lists?').waitFor(PATIENCE);
  await third.getByRole('button', { name: /Keep this device/ }).click();
  await eventually(async () => (await lists()).users.includes(stranger), PATIENCE);
  await openHiddenMediaSettings(first);
  await first.getByRole('button', { name: stranger }).waitFor(PATIENCE);
  await closeSettings(first);

  // A change written by another app is followed too, and what the first
  // device holds survives a reload.
  await me.setAccountData(HIDDEN_MEDIA, { user_ids: [friend.userId], room_ids: [] });
  await chip(first, harbor, 'Filtered').waitFor(PATIENCE);
  await chip(second, harbor, 'Filtered').waitFor(PATIENCE);
  await first.reload();
  await openGallery(first);
  await chip(first, harbor, 'Filtered').waitFor(PATIENCE);
  await sleep(QUIET);
  assert.deepEqual(await lists(), { users: [friend.userId], rooms: [] });
  await chip(first, harbor, 'Filtered').waitFor();

  // A device closed right after hiding the friend's media, before the hide
  // came back through the sync, still has the old list stored, while the
  // account and the device's own list have the friend. Started again, it
  // must not take the stored list for the account's and show the friend's
  // media while the first sync is under way.
  const profileDir = await mkdtemp(join(tmpdir(), 'media-filter-'));
  const listKey = `hiddenMedia${me.userId}`;
  const friendKey = `user:${friend.userId}`;
  const link = await slowLink();
  const restarting = await newDevice('restarting', undefined, profileDir, link.url);
  await login(restarting, accounts[0], link.url);
  await openGallery(restarting);
  await chip(restarting, harbor, 'Filtered').waitFor(PATIENCE);
  await me.setAccountData(HIDDEN_MEDIA, { user_ids: [], room_ids: [] });
  await chip(restarting, harbor, 'Filtered').waitFor({ state: 'detached', ...PATIENCE });
  // The whole browser goes, and the app's backend with it.
  await restarting.context().close();
  await me.setAccountData(HIDDEN_MEDIA, { user_ids: [friend.userId], room_ids: [] });
  const restarted = await newDevice(
    'restarted',
    {
      script: ([key, value]) => {
        // The hide this device made just before it closed.
        if (window.localStorage.getItem('test-restart-seeded') === null) {
          window.localStorage.setItem('test-restart-seeded', '1');
          window.localStorage.setItem(key, value);
        }
        // Every write of the list from here on, for the check below.
        const writes = [];
        window.hiddenListWrites = writes;
        const { setItem } = Storage.prototype;
        Storage.prototype.setItem = function traced(name, data) {
          if (name === key) writes.push(data);
          return setItem.call(this, name, data);
        };
      },
      arg: [listKey, JSON.stringify([friendKey])],
    },
    profileDir,
    link.url
  );
  // Its sync is slow, so the stored list has every chance to be taken for
  // the account's before the account's arrives.
  link.state.holdMs = QUIET;
  await restarted.goto(`${base}/`);
  await restarted.getByTestId('account-tab').waitFor(PATIENCE);
  await openGallery(restarted);
  await chip(restarted, harbor, 'Filtered').waitFor(PATIENCE);
  await eventually(async () => link.state.held > 0, PATIENCE);
  await sleep(QUIET);
  link.state.holdMs = 0;
  const writes = await restarted.evaluate(() => window.hiddenListWrites);
  assert.deepEqual(
    writes.filter((list) => !JSON.parse(list).includes(friendKey)),
    [],
    'the list never lost the friend while the sync was under way'
  );
  await chip(restarted, harbor, 'Filtered').waitFor();
  assert.deepEqual(await lists(), { users: [friend.userId], rooms: [] });

  // Media blocked in the room while the homeserver cannot be told stays
  // blocked when the device is closed and started again, and reaches the
  // account then, together with what another device hid in between.
  const stored = (page) =>
    page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) ?? '[]'), listKey);
  link.state.dropWrites = true;
  await roomMenu(restarted, 'Block Media');
  await eventually(async () => link.state.dropped > 0, PATIENCE);
  await restarted.context().close();
  assert.deepEqual(await lists(), { users: [friend.userId], rooms: [] });
  await me.setAccountData(HIDDEN_MEDIA, { user_ids: [friend.userId, stranger], room_ids: [] });
  link.state.dropWrites = false;
  const reconnected = await newDevice('reconnected', undefined, profileDir, link.url);
  await reconnected.goto(`${base}/`);
  await reconnected.getByTestId('account-tab').waitFor(PATIENCE);
  await eventually(async () => (await lists()).rooms.includes(gallery), PATIENCE);
  assert.deepEqual(await lists(), { users: [friend.userId, stranger], rooms: [gallery] });
  assert.deepEqual((await stored(reconnected)).sort(), [
    `room:${gallery}`,
    ...[friendKey, `user:${stranger}`].sort(),
  ]);
  await reconnected.context().close();
  link.close();
  await rm(profileDir, { recursive: true, force: true });

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What each page showed when a step failed says more than the failure.
    const shown = await Promise.all(
      pages.map(({ page }) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    pages.forEach(({ name, page }, index) => {
      console.error(`${name} URL: ${page.url()}`);
      console.error(`${name} PAGE: ${shown[index].slice(0, 1200)}`);
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-20);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT && pages.length > 0) {
      await pages[pages.length - 1].page
        .screenshot({ path: process.env.ROOM_TEST_SCREENSHOT })
        .catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      spoiler: true,
      spoilerText: true,
      hidden: true,
      filtered: true,
      room: true,
      sync: true,
      restart: true,
      unsent: true,
    })
  );
} finally {
  await Promise.all(contexts.map((context) => context.close().catch(() => undefined)));
  await browser.close();
}
