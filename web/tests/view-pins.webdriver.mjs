// What a user keeps is the same in every view of the desktop app: spaces
// pinned on the rail in a browser tab of the app show pinned in its window
// and in another tab within seconds, without a reload; unpinned in the
// window, they go in the tabs; the same after the app starts again. Two
// accounts are signed in (pins are kept per account, on its collapsed group).
//
// It runs as desktop-tabs does (tauri-driver, a debug build for the test
// homeservers, fresh app data, `DIRAC_TEST_OPENED_URLS`, a Playwright browser
// server at `PW_WS` for the tabs). Needs two accounts.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { desktopSettings } from './support/desktopSettings.mjs';
import { elementId, eventually, webdriver } from './support/webdriver.mjs';
import { device, goOnUnverified } from './support/homeserver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const opened = process.env.DIRAC_TEST_OPENED_URLS;
const pw = process.env.PW_WS;
if (!app || !homeserver || accounts.length < 2 || !opened || !pw) {
  console.log(
    'skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two), DIRAC_TEST_OPENED_URLS and PW_WS are not all set'
  );
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
/** How soon a pin made in one view must show in the others. */
const SOON = { timeout: 15_000 };
const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');

const [first, second] = accounts;
const b = await device(homeserver, second);
const space = await b.createRoom({
  name: `Pinned ${Date.now().toString(36)}`,
  creation_content: { type: 'm.space' },
});
const room = await b.createRoom({ name: 'Inside' });
await b.setState(space, 'm.space.child', room, { via: [b.server] });
await b.setAccountData('chat.dirac.pinned_spaces', { room_ids: [] });

const group = `[data-testid="account-group"][data-account="${b.userId}"]`;
const tile = `${group} button[data-id="${space}"]`;

/** The app's own process, if it runs. */
const appPid = () =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .find((pid) => {
      try {
        return readlinkSync(`/proc/${pid}/exe`) === app;
      } catch {
        return false;
      }
    });

const openedUrls = () =>
  existsSync(opened) ? readFileSync(opened, 'utf8').trim().split('\n').filter(Boolean) : [];

const startSession = () =>
  wd.session({ browserName: 'wry', 'tauri:options': { application: app } });

/** @type {Awaited<ReturnType<typeof startSession>> | undefined} */
let session;
const js = (script, ...args) => session.execute(script, ...args);
const click = (css) =>
  eventually(
    async () => {
      const [element] = await session.find(css);
      if (!element) return undefined;
      await session.click(element);
      return true;
    },
    { ...PATIENCE, what: css }
  );
const clickText = async (css, text) => {
  const element = await eventually(
    () =>
      js(
        `return Array.from(document.querySelectorAll(arguments[0]))
           .find((el) => (el.innerText ?? "").trim() === arguments[1]) ?? null`,
        css,
        text
      ),
    { ...PATIENCE, what: `${css} showing ${text}` }
  );
  await session.click(elementId(element));
};

/**
 * Whether B's group has the space pinned (`data-pinned`, the rail's own
 * pins). Its tile alone says less: a collapsed group also keeps the open
 * space and one with unread messages.
 */
const PINNED = `return !!document.querySelector(arguments[0] + '[data-pinned]');`;
const windowShows = () => js(PINNED, tile);
const tabShows = (page) =>
  page.evaluate((css) => !!document.querySelector(`${css}[data-pinned]`), tile);

/** Collapses B's group in the window. */
const collapseInWindow = async () => {
  await eventually(() => js('return !!document.querySelector(arguments[0]) || null', group), {
    ...PATIENCE,
    what: "the second account's group in the window",
  });
  const open = await js(
    `return document.querySelector(arguments[0] + ' [data-testid="account-toggle"][aria-expanded="true"]') ? true : null`,
    group
  );
  if (open) await click(`${group} [data-testid="account-toggle"]`);
  await eventually(
    () =>
      js(
        `return !!document.querySelector(arguments[0] + ' [data-testid="account-toggle"][aria-expanded="false"]') || null`,
        group
      ),
    { ...PATIENCE, what: 'the group to collapse in the window' }
  );
};
const collapseInTab = async (page) => {
  await page.locator(group).waitFor(PATIENCE);
  if (
    (await page.locator(`${group} [data-testid="account-toggle"][aria-expanded="true"]`).count()) >
    0
  )
    await page.locator(`${group} [data-testid="account-toggle"]`).click();
  await page
    .locator(`${group} [data-testid="account-toggle"][aria-expanded="false"]`)
    .waitFor(PATIENCE);
};

const pinInTab = async (page, entry) => {
  await page.locator(`${group} [data-testid="account-toggle"]`).click();
  await page.locator(tile).waitFor(PATIENCE);
  await page.locator(tile).click({ button: 'right' });
  await page.getByRole('button', { name: entry, exact: true }).click(PATIENCE);
  await page.getByRole('button', { name: entry, exact: true }).waitFor({ state: 'detached' });
  await collapseInTab(page);
};

const signInWindow = async () => {
  await eventually(
    () => js(`return !!document.querySelector('input[name="usernameInput"]') || null`),
    {
      ...PATIENCE,
      what: 'the login page',
    }
  );
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      js(
        `const user = document.querySelector('input[name="usernameInput"]');
         return !!user && !user.disabled && !user.closest('fieldset:disabled, [inert]') &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.body.innerText.includes('Looking for the homeserver') && !document.querySelector('[aria-label="Looking for the homeserver…"]') || null`,
        homeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  const [user] = await session.find('input[name="usernameInput"]');
  await session.type(user, first.user);
  const [password] = await session.find('input[name="passwordInput"]');
  await session.type(password, first.password);
  await click('button[type="submit"]');
  await eventually(() => js('return document.documentElement.dataset.account || null'), {
    ...PATIENCE,
    what: 'the window signed in',
  });
};

const openInBrowser = async () => {
  const settings = desktopSettings({ js });
  await settings.open('Desktop App');
  const before = openedUrls().length;
  await settings.press('Open Dirac in your browser');
  return eventually(() => openedUrls()[before], { ...PATIENCE, what: 'the opening address' });
};

/** Signs B in with Add Account in a tab, on the suite's homeserver. */
const addAccount = async (page) => {
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  const server = dialog.locator('#auth-server');
  await server.waitFor(PATIENCE);
  if (await server.isEditable()) {
    // A build that takes any homeserver: its address, as a person types it.
    await server.fill(homeserver);
    await server.press('Enter');
  } else {
    await server.click();
    await page.locator(`button[data-server="${homeserver}"]`).click(PATIENCE);
  }
  await page.waitForFunction(
    () => {
      const user = document.querySelector(
        '[data-testid="add-account"] input[name="usernameInput"]'
      );
      return !!user && !user.closest('[inert]');
    },
    null,
    PATIENCE
  );
  await dialog.locator('input[name="usernameInput"]').fill(second.user);
  await dialog.locator('input[name="passwordInput"]').fill(second.password);
  await dialog.getByRole('button', { name: 'Sign In', exact: true }).click();
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
};

/** What each tab's sockets carried about pins, for a failure's report. */
const frames = new Map();
const watchFrames = (page, name) => {
  const kept = [];
  frames.set(name, kept);
  const started = Date.now();
  page.on('websocket', (socket) => {
    const note = (way) => (frame) => {
      const text = typeof frame.payload === 'string' ? frame.payload : '';
      if (text.includes('room_ids') || text.includes('pinned_spaces')) {
        kept.push(`${Date.now() - started} ms ${way} ${text.slice(0, 300)}`);
      }
    };
    socket.on('framereceived', note('in'));
    socket.on('framesent', note('out'));
  });
};
const reportFrames = () =>
  frames.forEach((kept, name) => console.log(`tab ${name} frames:\n${kept.join('\n')}`));

const time = async (what, check) => {
  const started = Date.now();
  await eventually(async () => ((await check()) ? true : undefined), { ...SOON, what });
  return Date.now() - started;
};

const run = async () => {
  session = await startSession();
  await eventually(appPid, { what: "the app's process" });
  await signInWindow();
  const address = await openInBrowser();
  // Settings closes with Escape, as a person closes it.
  await js(
    `(document.activeElement ?? document.body).dispatchEvent(
       new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))`
  );
  await eventually(
    () => js(`return document.body.innerText.includes('Open in Browser') ? null : true`),
    { ...PATIENCE, what: 'Settings to close' }
  );

  const browser = await chromium.connect(pw);
  const context = await browser.newContext();
  const one = await context.newPage();
  watchFrames(one, 'one');
  await goOnUnverified(one);
  await one.goto(address);
  await one.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await addAccount(one);
  const two = await context.newPage();
  watchFrames(two, 'two');
  await goOnUnverified(two);
  await two.goto(new URL('/', address).href);
  await two.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);

  for (const page of [one, two]) await collapseInTab(page);
  await collapseInWindow();
  assert.equal(await windowShows(), false, 'the space shows before it was pinned');

  // Pinned in a tab: the window and the other tab show it, without a reload.
  await pinInTab(one, 'Pin');
  const inWindow = await time('the pin in the window', windowShows);
  const inTab = await time('the pin in the other tab', () => tabShows(two));
  console.log(
    `PASS pinned in a tab: the window shows it in ${inWindow} ms, the other tab in ${inTab} ms`
  );

  // Unpinned in the window: both tabs lose it.
  await click(`${group} [data-testid="account-toggle"]`);
  await js(
    `document.querySelector(arguments[0]).dispatchEvent(
       new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 200 }))`,
    tile
  );
  await clickText('button', 'Unpin');
  await eventually(
    async () => {
      const kept = await b.getAccountData('chat.dirac.pinned_spaces').catch(() => undefined);
      return kept && !kept.room_ids?.includes(space) ? true : undefined;
    },
    { ...PATIENCE, what: 'the account to keep the unpin' }
  );
  console.log('PASS the window unpinned it in the account');
  await collapseInWindow();
  await time('the unpin in the window', async () => !(await windowShows()));
  const goneOne = await time(
    'the unpin in the first tab',
    async () => !(await tabShows(one))
  ).catch((error) => {
    reportFrames();
    throw error;
  });
  const goneTwo = await time('the unpin in the second tab', async () => !(await tabShows(two)));
  console.log(`PASS unpinned in the window: gone in the tabs in ${goneOne} and ${goneTwo} ms`);

  // Pinned again in the second tab, then the app starts again: every view
  // shows it pinned, the tabs once they connect again.
  await pinInTab(two, 'Pin');
  await time('the second pin in the window', windowShows);
  await session.end();
  await eventually(() => (appPid() ? undefined : true), { ...PATIENCE, what: 'the app to quit' });
  session = await startSession();
  await eventually(() => js('return document.documentElement.dataset.account || null'), {
    ...PATIENCE,
    what: 'the window signed in again',
  });
  await collapseInWindow();
  await time('the pin in the window after a start', windowShows);
  for (const page of [one, two]) {
    await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
    await collapseInTab(page);
    await time('the pin in a tab after a start', () => tabShows(page));
  }
  console.log('PASS after the app starts again, the window and both tabs show the pin');
  const kept = await b.getAccountData('chat.dirac.pinned_spaces');
  assert.deepEqual(kept.room_ids, [space]);
  console.log('PASS the account keeps the pin');
  await browser.close();
};

try {
  await run();
} finally {
  await session?.end().catch(() => undefined);
}
