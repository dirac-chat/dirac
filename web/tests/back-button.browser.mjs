// What Back does in the real app at phone size, against a real homeserver.
// Android's Back button goes back in the WebView's history while there is
// any and leaves the app at its first entry, so the history must hold no
// page that only sends the user on: once signed in, Back on the room list
// leaves the app, here as in a browser tab. Back from a room, from the
// settings and from a dialog keeps working as it does. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device } from './support/homeserver.mjs';
import { logOut, openSettings, settingsOf } from './support/openSettings.mjs';
import { ssoGate } from './support/ssoGate.mjs';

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
const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];

const testSso = async (talk, event) => {
  const gate = await ssoGate(homeserver, accounts[0]);
  const withProvider = async (runCase) => {
    const context = await browser.newContext();
    try {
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
      const leaveForProvider = async () => {
        await page.getByRole('button', { name: 'Continue with SSO' }).click(PATIENCE);
        await page.getByRole('link', { name: 'Approve' }).waitFor(PATIENCE);
      };
      await runCase(page, leaveForProvider);
    } finally {
      await context.close();
    }
  };

  try {
    await withProvider(async (page, leaveForProvider) => {
      await page.goto(`${base}/tests/backend.html`);
      await page.goto(`${base}/#/login/`);
      await leaveForProvider();
      await page.goBack({ waitUntil: 'commit' });
      const username = page.locator('input[name="usernameInput"]');
      await username.waitFor(PATIENCE);
      // The forward entry counts toward history.length but is not reachable
      // by the rewind. Leave the depth an evicted first auth entry would.
      await page.evaluate(() => {
        history.replaceState({ ...history.state, __diracAuthDepth: history.length }, '');
      });
      await username.fill(accounts[0].user);
      await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
      await page.getByRole('button', { name: 'Sign In', exact: true }).click();
      await page.waitForURL(/#\/home\/$/, PATIENCE);
      await page
        .locator(`[data-room-id="${talk}"]`)
        .getByText('Talk', { exact: true })
        .waitFor(PATIENCE);
    });
    await withProvider(async (page, leaveForProvider) => {
      const roomEvent = `${base}/#/home/${encodeURIComponent(talk)}/${encodeURIComponent(event)}/`;
      await page.goto(roomEvent);
      await leaveForProvider();
      await page.getByRole('link', { name: 'Approve' }).click(PATIENCE);
      await page.waitForURL(roomEvent, PATIENCE);
      await page.getByTestId('timeline').locator(`[data-message-id="${event}"]`).waitFor(PATIENCE);
    });
  } finally {
    gate.close();
  }
};

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
  await friend.join(talk);
  const messageId = await friend.send(talk, 'a message to open');

  const roomRow = page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true });
  const back = async (target) => {
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForURL(target, PATIENCE);
  };
  const modalEntry = () =>
    page.waitForFunction(
      () => Boolean(window.history.state?.__diracModalHistoryToken),
      undefined,
      PATIENCE
    );
  const roomList = /#\/home\/$/;

  // The app is opened from another page: Back from its first page goes there,
  // which is leaving the app. (Firefox keeps no entry for the blank page a
  // tab starts with.)
  const outside = `${base}/manifest.json`;
  await page.goto(outside);
  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);

  // Several sign-in pages, one after another, as a user who looked at the
  // registration first sees them: one opened by a link, one by an address
  // typed into the address bar, and one by a link again. Each is on the
  // screen before the next is opened, as it is for a person.
  const registerLink = page.getByRole('link', { name: 'Register', exact: true });
  await registerLink.click(PATIENCE);
  await page.waitForURL(/#\/register\//, PATIENCE);
  await registerLink.waitFor({ ...PATIENCE, state: 'detached' });
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/reset-password/${encodeURIComponent(homeserver)}/`);
  await page.getByText('Remember your password?', { exact: false }).waitFor(PATIENCE);
  await page.getByRole('link', { name: 'Sign In', exact: true }).first().click(PATIENCE);
  await page.waitForURL(/#\/login\//, PATIENCE);
  // Another homeserver picked from the list, and back: at phone size the
  // list is a drawer with an entry of its own in the history, which the
  // page of the homeserver picked used to leave behind it.
  const pick = async (server) => {
    await page.locator('button[aria-pressed]').first().click(PATIENCE);
    await page.locator(`[data-server="${server}"]`).click(PATIENCE);
    await page.waitForFunction(
      (path) => window.location.hash.startsWith(path),
      `#/login/${encodeURIComponent(server)}`,
      PATIENCE
    );
    await page
      .locator('[data-server]')
      .first()
      .waitFor({ ...PATIENCE, state: 'detached' });
  };
  await pick('example.test');
  await pick(homeserver);
  // The form is drawn again once the page has looked the homeserver up:
  // what is typed before that is lost.
  await page.waitForFunction(
    () =>
      !!document.querySelector('input[name="usernameInput"]') &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    null,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  assert.equal(await page.locator('input[name="usernameInput"]').inputValue(), accounts[0].user);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await roomRow.waitFor(PATIENCE);
  assert.match(page.url(), /#\/home\/$/);

  // Back on the room list leaves the app: none of the sign-in pages is
  // left behind it.
  await back(outside);
  // Forward comes back to the room list, still signed in.
  await page.goForward();
  await roomRow.waitFor(PATIENCE);
  assert.match(page.url(), /#\/home\/$/);

  // Back from a room returns to the room list.
  await roomRow.click();
  await page.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  await back(roomList);
  await roomRow.waitFor(PATIENCE);
  assert.equal(await page.getByTestId('timeline').count(), 0);

  // Back from a page of the settings leads to their menu, and from there out
  // of them.
  await openSettings(page, 'About', PATIENCE);
  await back(/settings=menu/);
  await settingsOf(page).getByRole('button', { name: 'About', exact: true }).waitFor(PATIENCE);
  await back(roomList);
  await settingsOf(page).waitFor({ ...PATIENCE, state: 'detached' });

  // Back closes a dialog.
  await page.getByRole('button', { name: 'Add a room' }).click(PATIENCE);
  await page.getByText('Join with an address', { exact: true }).click(PATIENCE);
  const prompt = page.getByText('Enter a room or space address, a room ID or a Matrix link.', {
    exact: false,
  });
  await prompt.waitFor(PATIENCE);
  await modalEntry();
  await back(roomList);
  await prompt.waitFor({ ...PATIENCE, state: 'hidden' });
  await roomRow.waitFor(PATIENCE);

  // And Back on the room list leaves the app again.
  await back(outside);

  // Opened again while signed in, the app shows the room list, and Back
  // leaves it at once.
  await page.goto(`${base}/`);
  await roomRow.waitFor(PATIENCE);
  await back(outside);

  // At desktop size a space's own page leads on to Browse Rooms. Opened from a
  // room, that page comes after the room in the history: Back returns to
  // the room, whose entry the redirect used to erase.
  const crew = await me.createRoom({ name: 'Crew', creation_content: { type: 'm.space' } });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}/`);
  await roomRow.click(PATIENCE);
  await page.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  const inRoom = page.url();
  await page.locator(`button[data-id="${crew}"]`).click(PATIENCE);
  await page.waitForURL(/\/lobby\/?$/, PATIENCE);
  await back(inRoom);

  // Chromium may evict a page that still has a worker connection. Play
  // the persisted lifecycle events in the real room so the test always
  // exercises the path that previously reloaded the draft.
  const draft = 'held in the browser document';
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.fill(draft);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'unsent.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('keep this too'),
  });
  const attachment = page.getByText('unsent.txt', { exact: true }).first();
  await attachment.waitFor(PATIENCE);
  const keptDocument = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const leaving = () => resolve(false);
        window.addEventListener('beforeunload', leaving, { once: true });
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            window.removeEventListener('beforeunload', leaving);
            resolve(true);
          });
        });
      })
  );
  assert.equal(keptDocument, true, 'restoring the room attempted a reload');
  await composer.getByText(draft).waitFor(PATIENCE);
  await attachment.waitFor(PATIENCE);

  // Signing out leaves none of the account's pages behind the login page:
  // Back from it leaves the app, in a tab of its own here, instead of going
  // through the pages the account had open, each sending on to the login
  // page again.
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width: 1280, height: 900 });
  await tab.goto(outside);
  await tab.goto(`${base}/#/home/`);
  await tab.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click(PATIENCE);
  await tab.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);
  const login = tab.locator('input[name="usernameInput"]');
  const signOut = async () => {
    await logOut(tab, PATIENCE);
    await login.waitFor(PATIENCE);
  };
  await signOut();
  await tab.goBack({ waitUntil: 'commit' });
  await tab.waitForURL(outside, PATIENCE);
  await tab.goForward({ waitUntil: 'commit' });
  await login.waitFor(PATIENCE);
  // Going forward once more reopens an old route, not a deep link for the
  // next account. This room is shared with the next account.
  await tab.goForward({ waitUntil: 'commit' });
  await login.waitFor(PATIENCE);
  assert.equal(await tab.evaluate(() => sessionStorage.getItem('after_login_redirect_url')), null);
  await login.fill(accounts[1].user);
  await tab.locator('input[name="passwordInput"]').fill(accounts[1].password);
  await tab.getByRole('button', { name: 'Sign In', exact: true }).click();
  await tab.waitForURL(roomList, PATIENCE);
  const oldRoom = tab.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true });
  await oldRoom.click(PATIENCE);
  await tab.getByTestId('timeline').getByText('a message to open').waitFor(PATIENCE);

  // The browser can discard entries without renumbering the router's idx.
  // Simulate that case with an in-range index whose destination is missing.
  await tab.evaluate(() => {
    const { history } = window;
    const backBy = history.length - 1;
    history.replaceState({ ...history.state, idx: backBy }, '');
    const { go } = history;
    history.go = function pastEvictedRoot(delta) {
      if (delta <= -backBy) return;
      go.call(this, delta);
    };
  });
  await signOut();

  await testSso(talk, messageId);
  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext({
    viewport: { width: 412, height: 915 },
    isMobile: browserName !== 'firefox',
    hasTouch: true,
  });
  // The test homeserver is the app's default one, and the other is a name
  // that cannot exist, so that no step of the suite looks up a public
  // homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver, 'example.test'],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  // Every change of the history, for when a step fails.
  await context.addInitScript(() => {
    const log = [];
    /** @type {any} */ (window).__historyLog = log;
    const note = (what) =>
      log.push(
        `${Math.round(performance.now())} ${what} ${window.location.hash} ${JSON.stringify(
          window.history.state
        )}`
      );
    ['pushState', 'replaceState', 'go'].forEach((name) => {
      const original = History.prototype[name];
      History.prototype[name] = function patched(...args) {
        note(
          `${name}(${name === 'go' ? args[0] : JSON.stringify(args[0])}${
            name === 'go' ? '' : `, ${args[2]}`
          }) from`
        );
        const result = original.apply(this, args);
        note(`  after ${name}:`);
        return result;
      };
    });
    window.addEventListener('popstate', () => note('popstate'));
    window.addEventListener('hashchange', () => note('hashchange'));
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    const history = await page
      .evaluate(() => /** @type {any} */ (window).__historyLog ?? [])
      .catch(() => []);
    console.error(['HISTORY', ...history].join('\n'));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, backButton: true }));
  await context.close();
} finally {
  await browser.close();
}
