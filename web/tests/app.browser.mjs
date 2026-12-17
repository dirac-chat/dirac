// Drives the real app against a real homeserver: the parts that have moved to
// the backend. Like the `backend` suite it needs a homeserver and accounts;
// see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, png } from './support/homeserver.mjs';
import { watchKeptShown } from './support/keptShown.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const fillLogin = async (page, user, password) => {
  await page.waitForURL((url) => `${url.href}/`.startsWith(loginUrl), PATIENCE);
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
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const existing = [];
  for (const name of ['General', 'Release planning', 'Design review', 'Android builds', 'Random']) {
    existing.push([await me.createRoom({ name, preset: 'public_chat' }), name]);
  }

  // Keep two tabs on the login page so each can sign in after this tab.
  const loginTab = async (label) => {
    const tab = await context.newPage();
    tab.on('pageerror', (error) => errors.push(error.message));
    tab.on('console', (message) =>
      consoleLines.push(`${label} ${message.type()}: ${message.text()}`)
    );
    await tab.goto(`${base}/`);
    await tab.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    return tab;
  };
  const late = await loginTab('late');
  const survivor = await loginTab('survivor');

  // The right password opens the client on the home list.
  await fillLogin(page, accounts[0].user, accounts[0].password);
  for (const [roomId, name] of existing) {
    await row(page, roomId).getByText(name, { exact: true }).waitFor(PATIENCE);
  }
  assert.match(page.url(), /#\/home\//);

  // Signing in to the same account in the other tab goes to the account
  // this device has, and says so, instead of signing it in twice.
  await fillLogin(late, accounts[0].user, accounts[0].password);
  const notice = late.getByTestId('already-signed-in-notice');
  await notice.getByText(/^Switched to @.+, which was already signed in\.$/).waitFor(PATIENCE);
  await notice.getByRole('button', { name: 'OK' }).click();
  await row(late, existing[0][0]).waitFor(PATIENCE);
  assert.match(late.url(), /#\/home\//);
  await late.close();

  // Rooms made on another device show up without a reload: a room in the
  // home list, a space in the sidebar, and a direct chat under People.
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
  // A direct chat is listed in Home under People, not among the rooms.
  await page
    .getByTestId('home-room-list')
    .locator('[data-category-id="direct|direct"]')
    .locator('xpath=ancestor::header/following-sibling::div[1]')
    .locator(`[data-room-id="${chat}"]`)
    .waitFor(PATIENCE);

  // A message from someone else marks the room unread; reading it from the
  // row's menu clears that again.
  await friend.join(lounge);
  const greeting = await friend.send(lounge, 'anyone here?');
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

  // The space lists its room. The old Direct address leads to Home, which
  // lists the direct chat.
  await spaceTab.click();
  await row(page, bench).getByText('Bench').waitFor(PATIENCE);
  await page.goto(`${base}/#/direct/`);
  await page.waitForURL(`${base}/#/home/`, PATIENCE);
  await row(page, chat).waitFor(PATIENCE);

  // Old links can name the wrong section. The event stays selected as the
  // room opens under the correct section.
  const loungePath = `${encodeURIComponent(lounge)}/${encodeURIComponent(greeting)}`;
  for (const section of ['direct', encodeURIComponent(space)]) {
    await page.goto(`${base}/#/${section}/${loungePath}`);
    await page.waitForURL(`${base}/#/home/${loungePath}`, PATIENCE);
    await page.getByTestId('timeline').getByText('anyone here?').waitFor(PATIENCE);
  }
  await page.goto(`${base}/#/home/${encodeURIComponent(bench)}/`);
  await page.waitForURL(
    `${base}/#/${encodeURIComponent(space)}/${encodeURIComponent(bench)}`,
    PATIENCE
  );

  // Find Rooms, from the bar over the room list or with Ctrl+K, finds rooms, spaces and
  // direct chats by name, narrows to one kind with a prefix, and opens what
  // is picked: a room of a space inside its space.
  const finder = page.getByPlaceholder('Search in Room, DM, and Space names');
  const found = (roomId) => page.locator(`[data-focus-index][data-room-id="${roomId}"]`);
  // A room in two spaces is listed under, and opens in, the one that shares
  // its people (this account made both), not the one first by name: the
  // friend's space, which this account only joined.
  const annex = await friend.createRoom({
    name: 'Annex',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  await friend.setState(annex, 'm.space.child', bench, { via: [friend.server] });
  await me.join(annex);
  await page.locator(`button[data-id="${annex}"]`).waitFor(PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.getByTestId('find-room-bar').click();
  await finder.fill('bench');
  await found(bench).getByText('Workshop', { exact: true }).waitFor(PATIENCE);
  assert.equal(await found(bench).getByText('Annex', { exact: true }).count(), 0);
  await found(bench).click();
  await page.getByTestId('room-title').getByText('Bench').waitFor(PATIENCE);
  assert.ok(page.url().includes(encodeURIComponent(space)), page.url());
  await finder.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+k');
  await finder.fill('*');
  await found(space).waitFor(PATIENCE);
  assert.equal(await found(lounge).count(), 0);
  await finder.fill('#lounge');
  await found(lounge).waitFor(PATIENCE);
  assert.equal(await found(space).count(), 0);
  await finder.press('Enter');
  await page.getByTestId('room-title').getByText('Lounge, renamed').waitFor(PATIENCE);
  await page.keyboard.press('Control+k');
  await finder.fill(`@${friend.userId.slice(1).split(':')[0]}`);
  await found(chat).waitFor(PATIENCE);
  assert.equal(await found(lounge).count(), 0);
  await finder.fill('#common room');
  await page.getByText('No rooms matched "common room".', { exact: true }).waitFor(PATIENCE);
  await me.setState(lounge, 'm.room.name', '', { name: 'Common room' });
  await found(lounge).getByText('Common room', { exact: true }).waitFor(PATIENCE);
  await me.setState(lounge, 'm.room.name', '', { name: 'Lounge, renamed' });
  await page.getByText('No rooms matched "common room".', { exact: true }).waitFor(PATIENCE);

  // A direct mapping can outlive its member. An empty chat falls back to
  // the signed-in user for Find Rooms, even with a stale mapping.
  const solo = await me.createRoom({ name: 'Solo room' });
  await me.setAccountData('m.direct', { [friend.userId]: [chat, solo] });
  const username = (userId) => userId.slice(1).split(':')[0];
  await finder.fill(`@${username(me.userId)}`);
  await found(solo).waitFor(PATIENCE);
  await finder.fill(`@${username(friend.userId)}`);
  await found(chat).waitFor(PATIENCE);
  assert.equal(await found(solo).count(), 0);
  await page.keyboard.press('Control+k');
  await finder.waitFor({ state: 'detached' });
  await page.goto(`${base}/#/${encodeURIComponent(space)}/${encodeURIComponent(bench)}/`);
  await page.getByTestId('room-title').getByText('Bench').waitFor(PATIENCE);
  await page.keyboard.press('Control+k');
  // A query is searched in the kind its prefix names, also when the prefix
  // comes or changes with it: no direct chat is called "lounge", so nothing
  // is offered, and Enter opens nothing.
  await finder.fill('lounge');
  await found(lounge).waitFor(PATIENCE);
  // What is found stays while the rooms change underneath: a room renamed
  // and messages arriving elsewhere never empty the results, not even for a
  // frame.
  const stopWatching = await watchKeptShown(page, {
    shown: [`[data-focus-index][data-room-id="${lounge}"]`],
  });
  await me.setState(bench, 'm.room.name', '', { name: 'Bench, moved' });
  await page.getByTestId('room-title').getByText('Bench, moved').waitFor(PATIENCE);
  await me.send(bench, 'a message while the finder is open');
  await me.send(lounge, 'and one in the room found');
  await me.setState(bench, 'm.room.name', '', { name: 'Bench' });
  await page.getByTestId('room-title').getByText('Bench', { exact: true }).waitFor(PATIENCE);
  await page.waitForTimeout(1000);
  const kept = await stopWatching();
  assert.deepEqual(kept.broken, [], `the finder's results flashed (${kept.checks} checks)`);
  const before = page.url();
  await finder.evaluate((input) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '@lounge');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  await page.getByText('No rooms matched "lounge".', { exact: true }).waitFor(PATIENCE);
  assert.equal(await found(lounge).count(), 0);
  assert.equal(page.url(), before);
  await finder.waitFor();
  // The hotkey closes it again.
  await page.keyboard.press('Control+k');
  await finder.waitFor({ state: 'detached' });

  // An app launched at root restores the account's room and event, even
  // when an old installation left an unowned destination behind.
  await page.goto(`${base}/#/home/${loungePath}`);
  await page.getByTestId('timeline').getByText('anyone here?').waitFor(PATIENCE);
  await page.evaluate(() => localStorage.setItem('last_active_path', '/home/'));
  const second = await context.newPage();
  await second.goto(`${base}/`);
  await second.waitForURL(`${base}/#/home/${loungePath}`, PATIENCE);
  await second.getByTestId('timeline').getByText('anyone here?').waitFor(PATIENCE);
  await second.close();
  await row(page, lounge).getByText('Lounge, renamed').waitFor(PATIENCE);

  // The login page sends a logged-in user back to the client.
  await page.goto(loginUrl);
  await page.waitForURL(/#\/home\//);

  // A message in a room of a space makes the room unread; the space's menu
  // marks every room in it as read, and closes once they all are.
  await me.invite(bench, friend.userId);
  await friend.join(bench);
  await friend.send(bench, 'the bench is free');
  await spaceTab.click();
  await page.locator(`[data-room-id="${bench}"][data-highlight="true"]`).waitFor(PATIENCE);
  await spaceTab.click({ button: 'right' });
  const markSpaceRead = page.getByRole('button', { name: 'Mark as Read' });
  await markSpaceRead.click();
  await markSpaceRead.waitFor({ state: 'detached', ...PATIENCE });
  await page.locator(`[data-room-id="${bench}"][data-highlight="false"]`).waitFor(PATIENCE);

  const logOut = async () => {
    await page.getByTestId('account-tab').click();
    await page.getByRole('button', { name: 'Logout', exact: true }).click();
    await page
      .getByTestId('logout-dialog')
      .getByRole('button', { name: 'Logout', exact: true })
      .click();
  };

  // Both accounts have a saved event. Signing out here must open the other
  // account at its event, and a fresh launch must still open at that address.
  const otherRoom = await friend.createRoom({ name: 'Field notes' });
  const otherEvent = await friend.send(otherRoom, 'notes for the second account');
  const otherPath = `/home/${encodeURIComponent(otherRoom)}/${encodeURIComponent(otherEvent)}`;
  const otherUrl = `${base}/#${otherPath}`;
  await fillLogin(survivor, accounts[1].user, accounts[1].password);
  await row(survivor, otherRoom).waitFor(PATIENCE);
  await survivor.goto(otherUrl);
  await survivor
    .getByTestId('timeline')
    .getByText('notes for the second account')
    .waitFor(PATIENCE);
  const otherKey = `last_active_path:${friend.userId}`;
  // The address names the sign-in that left it: `{ path, signIn }`.
  await survivor.waitForFunction(
    ([key, path]) => {
      const stored = localStorage.getItem(key);
      try {
        return JSON.parse(stored ?? 'null')?.path === path;
      } catch {
        return stored === path;
      }
    },
    [otherKey, otherPath]
  );
  await survivor.close();

  await page.goto(`${base}/#/home/${loungePath}`);
  await page.getByTestId('timeline').getByText('anyone here?').waitFor(PATIENCE);
  await logOut();
  await page.waitForURL(otherUrl, PATIENCE);
  await page.getByTestId('timeline').getByText('notes for the second account').waitFor(PATIENCE);
  assert.equal(
    await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? 'null')?.path, otherKey),
    otherPath
  );

  const restart = await context.newPage();
  await restart.goto(`${base}/`);
  await restart.waitForURL(otherUrl, PATIENCE);
  await restart.getByTestId('timeline').getByText('notes for the second account').waitFor(PATIENCE);
  await restart.close();

  // Logging out of the last account returns to the login page for good.
  await logOut();
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.goto(`${base}/#/home/`);
  await page.waitForURL(/#\/login\//);

  // Signing in again works, as the same account and then as another: each
  // login starts on stores of its own, not on the ones the logout left.
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await fillLogin(page, accounts[0].user, accounts[0].password);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await row(page, lounge).click(PATIENCE);
  await composer.fill('Private draft for the first account');
  await page.evaluate(() => {
    document.documentElement.dataset.accountSwitch = 'same';
  });
  await logOut();
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await fillLogin(page, accounts[1].user, accounts[1].password);
  await row(page, lounge).click(PATIENCE);
  await composer.waitFor(PATIENCE);
  assert.equal(await page.locator('html').getAttribute('data-account-switch'), 'same');
  assert.ok(!(await composer.innerText()).includes('Private draft for the first account'));
  await logOut();
  await page.waitForURL(/#\/login\//, PATIENCE);

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  const config = {
    defaultHomeserver: 0,
    homeserverList: [homeserver],
    allowCustomHomeservers: false,
    hashRouter: { enabled: true, basename: '/' },
  };
  if (browserName === 'webkit') {
    // Playwright's route can miss config requests from tabs controlled by
    // the service worker. Keep the worker active for the media checks.
    await context.addInitScript((testConfig) => {
      const fetchFromNetwork = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin === location.origin && url.pathname === '/config.json') {
          return Promise.resolve(Response.json(testConfig));
        }
        return fetchFromNetwork(input, init);
      };
    }, config);
  } else {
    await context.route('**/config.json', (route) => route.fulfill({ json: config }));
  }
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(context, page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    for (const open of context.pages()) {
      const text = await open.evaluate(() => document.body.innerText).catch(() => '');
      console.error(['URL', open.url()].join(': '));
      console.error(['PAGE', text.slice(0, 1500)].join(': '));
    }
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      login: true,
      lists: true,
      restore: true,
      logout: true,
      loginAgain: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
