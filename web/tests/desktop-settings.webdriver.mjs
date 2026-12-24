// The settings of an account in two views of the desktop app at once: its
// window and a browser tab of it, which are one device, as the app keeps what
// a page keeps for both. Set up differently before accounts kept settings,
// both are asked, name what would become less private, and go by the app's
// own until then: what is read in the tab is not told to others. The answer
// in one holds in the other: kept separate, the account hears of nothing, and
// with its window closed to the tray the app tells by its own levels and
// keywords, also after a start; then by the account's, with the keyword it
// brought.
//
// It runs as desktop-tabs does (tauri-driver, a debug build for the test
// homeservers, fresh app data, `DIRAC_TEST_OPENED_URLS`, a Playwright browser
// server at `PW_WS`), on a session bus of its own, where the suite is the
// notification server, and needs `xdotool` (`XDOTOOL`) and two accounts, the
// first without settings yet.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { desktopSettings } from './support/desktopSettings.mjs';
import { device, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startNotificationServer } from './support/notificationServer.mjs';
import { closeSettings, openSettings, settingRow } from './support/openSettings.mjs';
import { openFromWindow, signInWindow } from './support/views.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';
import { askWindowToClose } from './support/x11.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const opened = process.env.DIRAC_TEST_OPENED_URLS;
const pw = process.env.PW_WS;
const config = process.env.XDG_CONFIG_HOME;
if (!app || !homeserver || accounts.length < 2 || !opened || !pw || !config) {
  console.log(
    'skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, DIRAC_TEST_OPENED_URLS, PW_WS and XDG_CONFIG_HOME are not all set'
  );
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
/** How long a notification that is not to come is waited for. */
const QUIET = 8_000;
const OF_ACCOUNT = 'chat.dirac.account_settings';
const xdotool = process.env.XDOTOOL ?? 'xdotool';
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
  displayname: 'Kit',
});
const chat = await me.createRoom({
  preset: 'trusted_private_chat',
  is_direct: true,
  invite: [friend.userId],
});
await friend.join(chat);
await me.setAccountData('m.direct', { [friend.userId]: [chat] });
const group = await me.createRoom({ name: 'Harbor walk', preset: 'public_chat' });
await friend.join(group);

const daemon = await startNotificationServer();
const appConfig = join(config, process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev');
mkdirSync(appConfig, { recursive: true });
// Closing the window hides it in the tray without asking first.
writeFileSync(
  join(appConfig, 'desktop-settings.json'),
  JSON.stringify({
    closeToTrayEnabled: true,
    closeWarningSeen: true,
    closeToTrayToastSeen: true,
    proxyUrl: null,
    callsDisabled: false,
  })
);

const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const start = () => wd.session({ browserName: 'wry', 'tauri:options': { application: app } });
let session = await start();
const js = (script, ...args) => session.execute(script, ...args);
const inWindow = desktopSettings({ js });
const until = (script, what, ...args) =>
  eventually(async () => (await js(script, ...args)) || undefined, { ...PATIENCE, what });
const step = (what) => console.log(`ok ${what}`);
const QUESTION = 'Which preferences should this device use?';
const LESS = 'Syncing will turn on “Typing and read receipts.”';
const OF_SERVER = 'in all your browsers on this server';
const ASKED = `return document.body.innerText.includes('${QUESTION}');`;
/** The app ends and starts again. */
const restart = async () => {
  await session.end();
  session = await start();
  await until(
    `document.querySelector('[data-testid="verify-later"]')?.click();
     return !!document.querySelector('[data-room-id="' + arguments[0] + '"]');`,
    'the window after a start',
    chat
  );
};

/** Which level is chosen for direct messages: the script runs on the page of the levels. */
const LEVEL = `
  const nameOf = (one) => one.getAttribute('aria-label') ??
    document.getElementById(one.getAttribute('aria-labelledby') ?? '')?.innerText ?? '';
  const group = [...document.querySelectorAll('[data-setting="levels"] [role="radiogroup"]')]
    .find((one) => /Direct messages/.test(nameOf(one)));
  const radio = group?.querySelector('[role="radio"][aria-checked="true"], input:checked');
  return radio ? radio.getAttribute('aria-label') ?? radio.innerText : null;`;
const windowLevel = () => js(LEVEL);
const tabLevel = (page) => page.evaluate(`(() => {${LEVEL}})()`);

/** The windows of the app that are on the screen. */
const shownWindows = () => {
  try {
    return execFileSync(xdotool, ['search', '--onlyvisible', '--name', '^Dirac'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
const putAway = async () => {
  await js("location.hash = '#/home/'");
  const [one] = await eventually(() => (shownWindows().length > 0 ? shownWindows() : undefined), {
    ...PATIENCE,
    what: 'a window of the app',
  });
  await askWindowToClose(one);
  await eventually(() => shownWindows().length === 0 || undefined, {
    ...PATIENCE,
    what: 'the window to hide in the tray',
  });
};
/** Whether the friend's next words in a room are told by the app. */
const told = async (roomId, words, patience = 20_000) => {
  const before = daemon.notifications.length;
  await friend.send(roomId, words);
  const found = () => daemon.notifications.slice(before).find(({ body }) => body.includes(words));
  await eventually(found, { timeout: patience, what: words }).catch(() => undefined);
  return !!found();
};
/** Up to where the friend sees that this account has read a room. */
const readSeen = async (roomId) => {
  const filter = encodeURIComponent(
    JSON.stringify({ room: { rooms: [roomId], timeline: { limit: 1 } }, presence: { types: [] } })
  );
  const { rooms } = await friend.get(`/sync?filter=${filter}&timeout=0`);
  const events = rooms?.join?.[roomId]?.ephemeral?.events ?? [];
  const receipts = events.find(({ type }) => type === 'm.receipt')?.content ?? {};
  return Object.keys(receipts).filter((id) => receipts[id]['m.read']?.[me.userId]);
};

const browser = await chromium.connect(pw);
try {
  await signInWindow(session, homeserver, accounts[0]);
  await until(
    `document.querySelector('[data-testid="verify-later"]')?.click();
     return !!document.querySelector('[data-room-id="' + arguments[0] + '"]');`,
    'the direct chat in the window',
    chat
  );
  // What the account has: levels from another device, and a keyword.
  const choice = (value) => ({ v: value, t: Date.now() });
  const levels = {
    'levels.dm': choice('notifySilent'),
    'levels.encryptedDm': choice('notifySilent'),
  };
  await inWindow.open('Notifications');
  const usual = await eventually(windowLevel, { ...PATIENCE, what: 'a level in the window' });
  await me.setAccountData(OF_ACCOUNT, { v: 1, s: levels });
  const synced = await eventually(
    async () => {
      const now = await windowLevel();
      return now && now !== usual ? now : undefined;
    },
    { ...PATIENCE, what: 'the synced level in the window' }
  );
  const [field] = await eventually(
    async () => {
      const fields = await session.find('[aria-label="Add a word"]');
      return fields.length > 0 ? fields : undefined;
    },
    { ...PATIENCE, what: 'the field of the keywords' }
  );
  await session.type(field, 'harbor');
  await inWindow.press('Add');
  await until(
    `return document.querySelector('[data-testid="settings-page"]').innerText.includes('harbor')`,
    'the keyword in the window'
  );
  step(`the window goes by the account: ${synced}`);

  // This device had an earlier version, with settings of its own.
  await inWindow.close();
  await js(
    `Object.keys(localStorage)
       .filter((key) => key.startsWith('settingsOf'))
       .forEach((key) => localStorage.removeItem(key));
     localStorage.setItem('settings', arguments[0]);`,
    JSON.stringify({
      hideActivity: true,
      notificationSettings: {
        defaults: { dm: 'ignore', encrypted_dm: 'ignore' },
        keywords: ['comet'],
      },
    })
  );
  await pause(1_000);
  assert.equal(
    await js(`return Object.keys(localStorage).some((key) => key.startsWith('settingsOf'))`),
    false
  );
  await restart();
  await inWindow.open('Notifications');
  await until(ASKED, 'the question in the window');
  const own = await windowLevel();
  assert.ok(own && ![usual, synced].includes(own), `the app's own level: ${own}`);
  assert.ok((await inWindow.text()).includes(LESS), 'what would become less private');
  assert.ok(!(await inWindow.text()).includes(OF_SERVER), 'said on a Dirac server alone');

  await inWindow.close();
  const address = await openFromWindow(session, opened);
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const tab = await context.newPage();
  await goOnUnverified(tab);
  await keepLinkPreviewsOff(tab);
  await tab.goto(address);
  await tab.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  const question = tab.getByText(QUESTION, { exact: true });
  await openSettings(tab, 'Notifications', PATIENCE);
  await question.waitFor(PATIENCE);
  await tab.getByText(LESS).waitFor(PATIENCE);
  assert.equal(await tab.getByText(OF_SERVER).count(), 0, 'said on a Dirac server alone');
  assert.equal(await tabLevel(tab), own);
  await closeSettings(tab, PATIENCE);
  step(`the window and the tab are asked, and go by the app's own: ${own}`);

  // The private choice holds: what is read here is not told.
  await friend.send(group, 'low water at noon');
  await tab.locator(`[data-room-id="${group}"]`).first().click(PATIENCE);
  await tab.getByTestId('timeline').getByText('low water at noon').first().waitFor(PATIENCE);
  await pause(4_000);
  await tab.evaluate(() => {
    window.location.hash = '#/home/';
  });
  assert.deepEqual(await readSeen(group), [], 'what the tab read is not told to others');
  step('what the tab reads is not told');

  await inWindow.open('Notifications');
  await until(ASKED, 'the question in the window still');
  await openSettings(tab, 'Notifications', PATIENCE);
  await tab.getByRole('button', { name: 'Keep separate', exact: true }).click(PATIENCE);
  await question.waitFor({ state: 'detached', ...PATIENCE });
  await until(`return !(() => {${ASKED}})()`, 'the question to go in the window, too');
  assert.deepEqual([await tabLevel(tab), await windowLevel()], [own, own]);
  await closeSettings(tab, PATIENCE);
  await inWindow.close();
  await pause(4_000);
  assert.deepEqual((await me.getAccountData(OF_ACCOUNT)).s, levels, "the account's stay");
  await putAway();
  const tellsByItsOwn = async (when) => {
    assert.ok(await told(group, `a comet ${when}`), `its own keyword, ${when}`);
    assert.ok(!(await told(chat, `two sails ${when}`, QUIET)), `its own level, ${when}`);
    assert.ok(!(await told(group, `the harbor ${when}`, QUIET)), `no other keyword, ${when}`);
  };
  await tellsByItsOwn('at dusk');
  step('kept separate in the tab, both go by their own, and so does the closed window');

  await restart();
  await tab.reload();
  await tab.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await openSettings(tab, 'Notifications', PATIENCE);
  assert.equal(await tabLevel(tab), own);
  assert.equal(await question.count(), 0);
  await closeSettings(tab, PATIENCE);
  await tab.close();
  await putAway();
  await tellsByItsOwn('at dawn');
  step('the same after a start, without the tab');

  // Now with the others.
  const again = await context.newPage();
  await goOnUnverified(again);
  await again.goto(new URL('/', address).href);
  await again.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await openSettings(again, 'Desktop App', PATIENCE);
  await settingRow(again, 'sync').getByRole('switch', { checked: false }).click(PATIENCE);
  await openSettings(again, 'Notifications', PATIENCE);
  await eventually(async () => (await tabLevel(again)) === synced || undefined, {
    ...PATIENCE,
    what: 'the synced level in the tab',
  });
  await Promise.all(
    ['harbor', 'comet'].map((word) =>
      again.getByRole('listitem').filter({ hasText: word }).waitFor(PATIENCE)
    )
  );
  await closeSettings(again, PATIENCE);
  assert.ok(await told(chat, 'the lamp is lit'), 'the synced level');
  assert.ok(await told(group, 'back to the harbor'), "the account's keyword");
  assert.ok(await told(group, 'one more comet'), 'the keyword this app brought');
  step("then by the account's, with the keyword it brought");
  console.log('desktop-settings: passed');
} catch (error) {
  console.error(
    `WINDOW ${String(await js('return document.body.innerText').catch(() => '')).slice(-900)}`
  );
  const pages = browser.contexts().flatMap((one) => one.pages());
  const last = pages.at(-1);
  if (last) console.error(`TAB ${(await last.innerText('body').catch(() => '')).slice(-1200)}`);
  throw error;
} finally {
  await browser.close().catch(() => undefined);
  await session.end().catch(() => undefined);
}
process.exit(0);
