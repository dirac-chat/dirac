// Proves that what the user changes in the Android app is there at the next
// start, also when Android ends the app right after the change. The WebView
// writes `localStorage` to disk seconds late, and the app keeps a copy of
// its own (`src/app/state/storageCopy.ts`). Each change is made by hand,
// the process is killed DIRAC_TEST_KILL_AFTER milliseconds (700) later, and
// the next start must show it:
//
// - the text typed into a composer;
// - a message sent: its text is not in the composer again, and it arrived
//   once;
// - a switch in the settings;
// - a collapsed account in the rail;
// - the account and the room opened last;
// - any value at all the app stores, and one it removes;
// - the theme switched from the system's to the other, from the start's
//   first frame on (needs ffmpeg, as android.app.mjs's start step does).
//
// Same needs as android.app.mjs: the test build installed on the device adb
// sees (ANDROID_SERIAL), its webview open to the suite, the homeserver
// reachable from the device, and two accounts in DIRAC_TEST_ACCOUNTS. It
// clears the app's data first. DIRAC_TEST_ROUNDS (2) is how often all of it
// is done; with DIRAC_TEST_COUNT=1 it goes on after a loss and prints how
// many there were, to measure an earlier build.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { checkRecreatedActivity } from './support/androidStart.mjs';
import { continueForNow, device, signInPrompt } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const killAfter = Number(process.env.DIRAC_TEST_KILL_AFTER ?? 700);
const rounds = Number(process.env.DIRAC_TEST_ROUNDS ?? 2);
const counting = process.env.DIRAC_TEST_COUNT === '1';
const PATIENCE = 90_000;

const shell = (command) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), 'shell', command], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();
const pid = () => {
  try {
    return shell(`pidof ${pkg}`);
  } catch {
    return '';
  }
};
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = async (what, check, timeout = PATIENCE) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const value = await Promise.resolve()
      .then(check)
      .catch(() => undefined);
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(250);
  }
};

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
assert.ok(phone, 'no Android device');

/** The app's page in the process running now, once the app is mounted in it. */
const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const page = await until("the app's page", () =>
    phone
      .webViews()
      .filter((view) => view.pkg() === pkg && view.pid() === current)
      .at(-1)
      ?.page()
  );
  // A start that puts changes back loads the page once more.
  await until('the app', () =>
    page.evaluate(
      () =>
        document.readyState === 'complete' && document.querySelector('#root')?.childElementCount > 0
    )
  );
  return page;
};

/** Signs `account` in through the backend, as the login screen does. */
const signIn = (page, { user, password }) =>
  page.evaluate(
    async ({ server, name, secret }) => {
      const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
      return new Promise((resolve, reject) => {
        let connection;
        let account;
        const ask = (id, method, params) =>
          invoke('plugin:dirac-host-tauri|send', {
            connection,
            messages: [{ t: 'req', id, account, method, params }],
          });
        const channel = transformCallback((batch) => {
          const list = Array.isArray(batch) ? batch : batch?.message ?? [];
          [].concat(list).forEach((down) => {
            if (down?.t !== 'res') return;
            if (!down.ok) reject(new Error(`sign-in step ${down.id} failed`));
            else if (down.id === 1) {
              account = down.result.account;
              ask(2, 'auth.discover', { server });
            } else if (down.id === 2) {
              ask(3, 'auth.loginPassword', { server, user: name, password: secret });
            } else resolve(down.result?.account);
          });
        });
        setTimeout(() => reject(new Error('sign-in: no answer in 60 s')), 60_000);
        invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
          .then((number) => {
            connection = number;
            return ask(1, 'accounts.beginLogin', {});
          })
          .catch(reject);
      });
    },
    { server: homeserver, name: user, secret: password }
  );

/** Answers what a start may ask before the app is free to use. */
const clearPrompts = async (page) => {
  const media = page.getByText('Load media automatically on mobile data?');
  const shows = (locator) =>
    locator
      .first()
      .waitFor({ state: 'visible', timeout: 6_000 })
      .then(() => true)
      .catch(() => false);
  for (let answered = 0; answered < 4; answered += 1) {
    /* eslint-disable no-await-in-loop */
    if (await shows(signInPrompt(page))) await continueForNow(page, { timeout: PATIENCE });
    else if (await shows(media)) {
      await page.getByRole('button', { name: 'Always', exact: true }).click({ timeout: PATIENCE });
      await media.waitFor({ state: 'hidden', timeout: PATIENCE });
    } else return;
    /* eslint-enable no-await-in-loop */
  }
};

let page;
/** Kills the app a moment after the change just made, and starts it again. */
const killAndStart = async () => {
  await sleep(killAfter);
  shell(`am force-stop ${pkg}`);
  await until('the process to end', () => !pid());
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
};

let checks = 0;
const lost = [];
const check = async (what, holds) => {
  checks += 1;
  const kept = await until(what, holds, 20_000).catch(() => false);
  if (!kept) {
    lost.push(what);
    if (!counting) throw new Error(`lost when the app ended: ${what}`);
  }
  console.log(`${kept ? 'kept' : 'LOST'}: ${what}`);
};

const at = () => page.evaluate(() => decodeURIComponent(window.location.hash));
const composer = () => page.locator('[data-editable-name="RoomInput"]');
const click = (locator) => locator.click({ timeout: PATIENCE });
const back = () => click(page.getByRole('button', { name: 'Back', exact: true }).first());
const usable = (room) =>
  page.evaluate((id) => {
    const row = document.querySelector(`[data-room-id="${id}"]`);
    return !!row && !row.closest('[inert]') && row.getClientRects().length > 0;
  }, room);
const openRoom = async (room) => {
  if (!(await usable(room))) await back();
  await until('the room list', () => usable(room));
  await click(page.locator(`[data-room-id="${room}"]`));
  await until('the room open', async () => (await at()).includes(room));
};
const group = (account) => page.locator(`[data-testid="account-group"][data-account="${account}"]`);

const [mine, other] = await Promise.all(accounts.slice(0, 2).map((one) => device(homeserver, one)));
const rooms = {
  draft: await mine.createRoom({ name: 'Packing list', preset: 'private_chat' }),
  last: await mine.createRoom({ name: 'Route notes', preset: 'private_chat' }),
  other: await other.createRoom({ name: 'Garden plans', preset: 'private_chat' }),
};

shell(`pm clear ${pkg}`);
// Android's own question would lie over the app.
shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS || true`);
shell(`am start -n ${pkg}/.MainActivity`);
page = await attach();
await signIn(page, accounts[1]);
await signIn(page, accounts[0]);
await page.reload();
await page.locator(`[data-room-id]`).first().waitFor({ timeout: PATIENCE });
await clearPrompts(page);
if ((await group(mine.userId).getAttribute('data-active')) !== 'true') {
  await click(group(mine.userId).getByTestId('account-home'));
}
await until('the first account', () => usable(rooms.draft));
console.log('signed in two accounts');

const switchIn = (title) =>
  page
    .locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole('switch') })
    .last()
    .getByRole('switch');
const openGeneral = async () => {
  await click(page.getByTestId('account-tab'));
  await click(page.getByRole('button', { name: 'General', exact: true }));
};

/* eslint-disable no-await-in-loop */
for (let round = 1; round <= rounds; round += 1) {
  // The text of a draft, typed with the composer still on screen.
  await openRoom(rooms.draft);
  const draft = `Rope, lamp and a map ${round}`;
  await click(composer());
  await page.keyboard.type(draft);
  await killAndStart();
  await check('the text typed into a composer', async () =>
    (await composer().innerText()).includes(draft)
  );

  // Sent: the same text is gone from the composer for good.
  if (!(await composer().innerText()).includes(draft)) {
    await click(composer());
    await page.keyboard.type(draft);
  }
  await click(composer());
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await until('the composer to empty', async () => !(await composer().innerText()).includes(draft));
  await killAndStart();
  await composer().waitFor({ timeout: PATIENCE });
  await page.getByTestId('timeline').getByText(draft).first().waitFor({ timeout: PATIENCE });
  await check(
    'a sent message is not a draft again',
    async () => !(await composer().innerText()).includes(draft)
  );
  await until('the message on the homeserver', async () => {
    const { length } = (await mine.latest(rooms.draft, 20)).filter(
      (event) => event.content?.body === draft
    );
    assert.ok(length < 2, 'the message arrived twice');
    return length === 1;
  });

  // The room opened last.
  await openRoom(rooms.last);
  await killAndStart();
  await check('the room opened last', async () => (await at()).includes(rooms.last));

  // A switch in the settings.
  await openRoom(rooms.draft);
  await back();
  await openGeneral();
  const before = await switchIn('Markdown Formatting').getAttribute('aria-checked');
  await click(switchIn('Markdown Formatting'));
  await until(
    'the switch to turn',
    async () => (await switchIn('Markdown Formatting').getAttribute('aria-checked')) !== before
  );
  await killAndStart();
  await page.getByTestId('account-tab').waitFor({ state: 'attached', timeout: PATIENCE });
  if (!(await usable(rooms.draft))) await back();
  await openGeneral();
  await switchIn('Markdown Formatting').waitFor({ timeout: PATIENCE });
  await check(
    'a switch in the settings',
    async () => (await switchIn('Markdown Formatting').getAttribute('aria-checked')) !== before
  );
  await killAndStart();

  // A collapsed account in the rail, and one opened out again.
  await page.getByTestId('account-tab').waitFor({ state: 'attached', timeout: PATIENCE });
  if (!(await usable(rooms.draft))) await back();
  const toggle = () => group(other.userId).getByTestId('account-toggle');
  const open = await toggle().getAttribute('aria-expanded');
  await click(toggle());
  await killAndStart();
  await toggle().waitFor({ state: 'attached', timeout: PATIENCE });
  await check(
    'a collapsed account in the rail',
    async () => (await toggle().getAttribute('aria-expanded')) !== open
  );

  // The other account and its room.
  if (!(await usable(rooms.draft))) await back();
  await click(group(other.userId).getByTestId('account-home'));
  await until("the other account's list", () => usable(rooms.other));
  await openRoom(rooms.other);
  await killAndStart();
  await group(other.userId).waitFor({ state: 'attached', timeout: PATIENCE });
  await check(
    'the account opened last, at its room',
    async () =>
      (await group(other.userId).getAttribute('data-active')) === 'true' &&
      (await at()).includes(rooms.other)
  );

  // Whatever else the app stores, and what it removes.
  const value = `round ${round}`;
  await page.evaluate((v) => localStorage.setItem('kept-test', v), value);
  await killAndStart();
  await check(
    'any stored value',
    async () => (await page.evaluate(() => localStorage.getItem('kept-test'))) === value
  );
  await page.evaluate((v) => localStorage.setItem('kept-test', v), value);
  await sleep(8_000);
  await page.evaluate(() => localStorage.removeItem('kept-test'));
  await killAndStart();
  await check(
    'a removed value',
    async () => (await page.evaluate(() => localStorage.getItem('kept-test'))) === null
  );

  if (!(await usable(rooms.other))) await back();
  await click(group(mine.userId).getByTestId('account-home'));
  await until('the first account', () => usable(rooms.draft));
}
/* eslint-enable no-await-in-loop */

// The theme switched from the system's to the other, in the settings: every
// frame of the next start is in it, also while the WebView's storage still
// follows the system.
const night = /: (yes|no|auto|custom)/.exec(shell('cmd uimode night'))?.[1];
const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
const shows = (theme) =>
  until(`the page in the ${theme} theme`, () =>
    page.evaluate((name) => document.documentElement.classList.contains(name), `${theme}-theme`)
  );
try {
  for (let round = 1; round <= rounds; round += 1) {
    /* eslint-disable no-await-in-loop */
    for (const [system, chosen] of [
      ['light', 'dark'],
      ['dark', 'light'],
    ]) {
      shell(`cmd uimode night ${system === 'dark' ? 'yes' : 'no'}`);
      await page.evaluate((theme) => {
        const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
        settings.useSystemTheme = true;
        settings.themeId = `${theme}-theme`;
        localStorage.setItem('settings', JSON.stringify(settings));
        window.location.reload();
      }, chosen);
      await sleep(1_000);
      page = await attach();
      // Playwright gives the page a light system, unless told not to.
      await page.emulateMedia({ colorScheme: null });
      await shows(system);
      await page.getByTestId('account-tab').waitFor({ state: 'attached', timeout: PATIENCE });
      if (!(await usable(rooms.draft))) await back();
      await openGeneral();
      await switchIn('System Theme').waitFor({ timeout: PATIENCE });
      // The WebView has written what follows the system for certain.
      await sleep(8_000);
      await click(switchIn('System Theme'));
      await shows(chosen);
      // At once: after a quiet while the WebView writes a lone change soon.
      shell(`am force-stop ${pkg}`);
      await until('the process to end', () => !pid());
      shell('input keyevent KEYCODE_HOME');
      await sleep(1_500);
      checks += 1;
      await checkRecreatedActivity({
        adb,
        serial,
        pkg,
        expected: chosen,
        name: `killed-after-choosing-${chosen}`,
        shots: process.env.ANDROID_TEST_SCREENSHOTS,
        launch: () => shell(`am start -n ${pkg}/.MainActivity`),
      }).catch((error) => {
        lost.push(error.message);
        if (!counting) throw error;
        console.log(`LOST: ${error.message}`);
      });
      page = await attach();
      // The app puts back what the WebView lost with a reload.
      const lostIt = await page.evaluate(() => window.performance.navigation.type === 1);
      console.log(`the WebView had ${lostIt ? 'lost' : 'kept'} the choice`);
    }
    /* eslint-enable no-await-in-loop */
  }
} finally {
  if (night) shell(`cmd uimode night ${night}`);
}

await phone.close();
console.log(
  counting ? `lost ${lost.length} of ${checks}: ${lost.join('; ')}` : `ok: ${checks} changes kept`
);
process.exit(0);
