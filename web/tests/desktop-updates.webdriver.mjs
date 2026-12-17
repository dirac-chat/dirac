/* eslint-disable no-await-in-loop */
// The desktop app looking for updates, against a feed and a signing key made
// for the run: "Check for Updates…" in the menu of the tray icon and what it
// answers, the looks the app makes by itself while it runs, an update left
// for later, and one installed. The menus and message boxes are the real
// ones. See the README for the build it takes, and what it needs.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { desktopPlatform } from './support/desktopPlatform.mjs';
import { nativeUi } from './support/nativeUi.mjs';
import { startUpdateFeed } from './support/updateFeed.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';

const built = process.env.DIRAC_APP;
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const onWindows = process.platform === 'win32';
const config = process.env.XDG_CONFIG_HOME ?? process.env.APPDATA;
/**
 * On Windows, the installer that updates the installed app: a build of
 * version 99.0.0, the one it is offered as, which the app's update window
 * finds in place once it is installed.
 */
const setup = process.env.DIRAC_UPDATE;
if (!built || !config || (onWindows && !setup)) {
  console.log('skipped: DIRAC_APP and XDG_CONFIG_HOME (or APPDATA, and DIRAC_UPDATE) are needed');
  process.exit(0);
}
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 60_000 };
/** How often the app looks by itself here. */
const EVERY = 20_000;
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// On Linux the updater puts the file it downloaded in the place of the
// program, so the app runs from a copy. The update is that program with
// something after it, which runs the same.
const folder = mkdtempSync(join(tmpdir(), 'dirac-updates-'));
const app = onWindows ? built : join(folder, basename(built));
const MARK = 'the update';
let update = join(folder, 'update');
if (onWindows) update = /** @type {string} */ (setup);
else {
  copyFileSync(built, app);
  copyFileSync(built, update);
  appendFileSync(update, MARK);
}
const updated = () => readFileSync(app).subarray(-MARK.length).toString() === MARK;

const feed = await startUpdateFeed(readFileSync(update));
// For the app, which the driver starts (on Windows this suite does).
Object.assign(process.env, {
  DIRAC_TEST_UPDATE_FEED: feed.url,
  DIRAC_TEST_UPDATE_KEY: feed.key,
  DIRAC_TEST_UPDATE_EVERY_SECS: String(EVERY / 1000),
});
mkdirSync(join(config, identifier), { recursive: true });
writeFileSync(
  join(config, identifier, 'desktop-settings.json'),
  JSON.stringify({
    closeToTrayEnabled: true,
    closeWarningSeen: true,
    closeToTrayToastSeen: true,
    proxyUrl: null,
    callsDisabled: false,
  })
);

let origin = process.env.WEBDRIVER_URL;
let driver;
if (!origin) {
  const port = Number(process.env.WEBDRIVER_PORT ?? 4444);
  const native = process.env.WEBKIT_DRIVER ?? '/usr/bin/WebKitWebDriver';
  driver = spawn(
    'tauri-driver',
    ['--port', port, '--native-port', port + 1, '--native-driver', native].map(String),
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
  origin = `http://127.0.0.1:${port}`;
  await eventually(async () => (await fetch(`${origin}/status`)).ok, {
    ...PATIENCE,
    what: 'tauri-driver',
  });
}

const CHECK = 'Check for Updates…';
const CHECKING = 'Checking for Updates…';
const DOWNLOADING = 'Downloading Update…';
const RESTART = 'Restart to Update';
const AVAILABLE = 'Update Available';
const UP_TO_DATE = 'Dirac is up to date';
const NO_ANSWER = 'Could not check for updates';
const NOT_INSTALLED = 'Could not install the update';
const LOSES = 'Restart before the message is sent?';
const ANSWERS = [AVAILABLE, UP_TO_DATE, NO_ANSWER, NOT_INSTALLED, LOSES];
const install = (version) => `Install Update ${version}…`;

/**
 * On Windows, the titles of the windows on the screen of the processes so
 * named (`*` for any letters).
 */
const windowsOf = (name) =>
  onWindows
    ? execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Get-Process -Name '${name}' -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | ForEach-Object MainWindowTitle; exit 0`,
        ],
        { encoding: 'utf8' }
      )
        .split(/\r?\n/)
        .filter(Boolean)
    : [];
/** The folders the app writes an installer to, which its window removes. */
const installerFolders = () =>
  readdirSync(tmpdir()).filter((name) => /^Dirac-.+-update-\d+-\d+$/.test(name));

const ui = nativeUi();
const platform = desktopPlatform(identifier);
const session = await platform.start(webdriver(origin), app);
const js = (script, ...args) => session.execute(script, ...args);
let pid;

/** A picture of the whole screen, where something can take one. */
const shot = (name) => {
  if (!shots || !process.env.SCREENSHOT) return;
  execFileSync(process.env.SCREENSHOT, [join(shots, `${name}.png`)], { stdio: 'ignore' });
};
const item = () =>
  ui.menu(pid).find(({ label }) => /Updat/.test(label) && label !== 'Disable Proxy and Restart');
const itemSays = async (label, enabled) => {
  let seen;
  await eventually(
    () => {
      seen = item();
      return (seen?.label === label && seen.enabled === enabled) || undefined;
    },
    { timeout: 20_000, what: `the menu item "${label}"` }
  ).catch((error) => {
    throw new Error(`${error.message}; it is ${JSON.stringify(seen)}`);
  });
};
/** Chooses the item, which may say just then that the app looks by itself. */
const choose = (label) =>
  eventually(
    () => {
      ui.choose(pid, label);
      return true;
    },
    { timeout: 20_000, what: `to choose "${label}"` }
  );
const answersUp = () => ui.shown().filter((title) => ANSWERS.includes(title));
/** The app looks by itself `times` more times, and shows nothing. */
const silentLooks = async (times) => {
  const before = feed.looks;
  await eventually(
    () => {
      assert.deepEqual(answersUp(), [], 'a look of the app itself shows something');
      return feed.looks >= before + times || undefined;
    },
    { timeout: (times + 1) * EVERY * 1.5, interval: 500, what: 'the app looks by itself' }
  );
  await sleep(2_000);
  assert.deepEqual(answersUp(), [], 'a look of the app itself shows something');
};
const passed = (what) => console.log(`ok: ${what}`);
/** The rail's update tile: its state and screen reader name, or none. */
const tile = () =>
  js(
    `const t = document.querySelector('[data-testid="update-tab"]');
     return t ? [t.dataset.state, t.getAttribute('aria-label')] : null;`
  );
const tileSays = (state, label) =>
  eventually(
    async () => {
      const seen = await tile();
      return state === null
        ? seen === null || undefined
        : (seen?.[0] === state && seen[1] === label) || undefined;
    },
    { ...PATIENCE, what: `the rail's update tile ${state}` }
  );
const READY = 'Update Ready. Dirac 99.0.0 · Click to install';
const RESTART_TILE = 'Restart to Update. Dirac 99.0.0 is installed · Click to restart';
/** Reloads the page, as a deployment or the user would: the tile is read afresh. */
const reload = async () => {
  await js('window.__notReloaded = true; setTimeout(() => location.reload(), 0)');
  await eventually(async () => (await js('return window.__notReloaded ?? null')) === null, {
    ...PATIENCE,
    what: 'the reload',
  });
};
const signedIn = !!(homeserver && account);

const signIn = async (server, { user, password }) => {
  const find = (css) =>
    eventually(async () => (await session.find(css))[0], { ...PATIENCE, what: css });
  await js('location.hash = arguments[0]', `#/login/${encodeURIComponent(server)}/`);
  await eventually(
    () =>
      js(
        `return [...document.querySelectorAll('input')].some((i) => i.value === arguments[0]) &&
           !!document.querySelector('input[name="usernameInput"]') || null`,
        server
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await session.type(await find('input[name="usernameInput"]'), user);
  await session.type(await find('input[name="passwordInput"]'), password);
  await session.click(await find('button[type="submit"]'));
  await find('[data-testid="account-tab"]');
};

try {
  await eventually(() => js('return document.querySelector("input, button") && true'), {
    ...PATIENCE,
    what: "the app's page",
  });
  [pid] = ui.pids(app);
  assert.ok(pid, 'the app does not run');

  // At its start the app looks, finds nothing newer and says nothing.
  await eventually(() => feed.looks > 0 || undefined, { ...PATIENCE, what: 'the first look' });
  await itemSays(CHECK, true);
  assert.deepEqual(answersUp(), []);
  await silentLooks(1);
  passed('looks at its start and again by itself, without a word when there is nothing');

  // Asked for, it answers.
  feed.hold('feed');
  const before = feed.looks;
  await choose(CHECK);
  await itemSays(CHECKING, false);
  shot('menu-checking');
  // A second choice starts nothing, whatever its way here.
  await session.executeAsync(
    `const done = arguments[arguments.length - 1];
     window.__TAURI_INTERNALS__.invoke('updates_choose').then(() => done(true), (e) => done(String(e)));`
  );
  await sleep(1_000);
  assert.equal(feed.looks, before + 1, 'two looks at once');
  feed.release();
  await ui.box(UP_TO_DATE);
  shot('up-to-date');
  // While the answer is open the item brings it to the front, and looks for nothing.
  await itemSays(CHECK, true);
  const answered = feed.looks;
  await choose(CHECK);
  await sleep(1_000);
  assert.equal(feed.looks, answered, 'a look with the answer open');
  assert.deepEqual(answersUp(), [UP_TO_DATE]);
  await ui.answer(UP_TO_DATE, true);
  await itemSays(CHECK, true);
  assert.equal(answersUp().length, 0, 'a second answer');
  passed('says that it is up to date, once');

  await feed.stop();
  await choose(CHECK);
  await ui.box(NO_ANSWER);
  shot('no-answer');
  await ui.answer(NO_ANSWER, true);
  await itemSays(CHECK, true);
  const down = Date.now();
  while (Date.now() < down + EVERY * 1.5) {
    assert.deepEqual(answersUp(), [], "a failed look of the app's own shows something");
    await sleep(1_000);
  }
  await feed.start();
  passed('says why it could not look, and only when asked');

  // Found by itself: it asks, once for each version.
  feed.offer = '98.0.0';
  await ui.box(AVAILABLE, EVERY * 3);
  shot('available');
  await itemSays(install('98.0.0'), true);
  // The question holds nothing up, and a second one never comes.
  const open = feed.looks;
  await eventually(
    () => {
      assert.equal(answersUp().length, 1, 'two boxes at once');
      return feed.looks >= open + 2 || undefined;
    },
    { timeout: EVERY * 4, interval: 500, what: 'looks while the question is open' }
  );
  // Chosen meanwhile, the item brings the question back, and starts nothing.
  const chosen = feed.looks;
  await choose(install('98.0.0'));
  await sleep(1_000);
  assert.equal(feed.looks, chosen, 'a look while the question is open');
  assert.deepEqual(answersUp(), [AVAILABLE]);
  await ui.answer(AVAILABLE, false);
  await itemSays(install('98.0.0'), true);
  await silentLooks(2);
  await itemSays(install('98.0.0'), true);
  passed('asks about an update once, keeps it in the menu, and looks on meanwhile');
  await choose(install('98.0.0'));
  await ui.box(AVAILABLE);
  await ui.answer(AVAILABLE, false);
  feed.offer = '98.5.0';
  await ui.box(AVAILABLE, EVERY * 3);
  // A newer one found while it is open takes its place there.
  const asked = feed.looks;
  feed.offer = '99.0.0';
  await eventually(() => feed.looks > asked || undefined, {
    timeout: EVERY * 2,
    what: 'the next look',
  });
  await itemSays(install('99.0.0'), true);
  assert.deepEqual(answersUp(), [AVAILABLE], 'two boxes at once');
  await ui.answer(AVAILABLE, false);
  await silentLooks(1);
  await itemSays(install('99.0.0'), true);
  passed('offers it again from the menu, and asks about a newer one in the same box');

  if (homeserver && account) {
    await signIn(homeserver, account);
    const press = (text) =>
      eventually(
        () =>
          js(
            `const found = [...document.querySelectorAll('button')]
               .find((b) => b.innerText.trim() === arguments[0]);
             found?.click();
             return !!found || null;`,
            text
          ),
        { ...PATIENCE, what: `the button ${text}` }
      );
    const button = () =>
      js(
        `const b = document.querySelector('[data-testid="check-for-updates"]');
         return b && [b.innerText.trim(), !b.disabled];`
      );
    const says = (label, enabled) =>
      eventually(
        async () => {
          const found = await button();
          return (found?.[0] === label && found[1] === enabled) || undefined;
        },
        { ...PATIENCE, what: `the button "${label}" in Settings` }
      );
    await session.click((await session.find('[data-testid="account-tab"]'))[0]);
    await press('About');
    await says(install('99.0.0'), true);
    if (shots) writeFileSync(join(shots, 'settings.png'), await session.screenshot());
    feed.hold('feed');
    await press(install('99.0.0'));
    await says(CHECKING, false);
    feed.release();
    await ui.box(AVAILABLE);
    await ui.answer(AVAILABLE, false);
    await says(install('99.0.0'), true);
    passed('the button in Settings does as the menu item');

    // The tile under Settings at the top of the rail: there from the page's
    // load (a reload, which also closes Settings), named by the version, and
    // a click does what the menu item does.
    await reload();
    await tileSays('available', READY);
    feed.hold('feed');
    await js(`document.querySelector('[data-testid="update-tab"]').click()`);
    await itemSays(CHECKING, false);
    feed.release();
    await ui.box(AVAILABLE);
    await ui.answer(AVAILABLE, false);
    await tileSays('available', READY);
    // Gone once a look finds nothing newer, back as soon as one finds it.
    feed.offer = '0.0.1';
    await choose(install('99.0.0'));
    await ui.box(UP_TO_DATE);
    await ui.answer(UP_TO_DATE, true);
    await tileSays(null);
    feed.offer = '99.0.0';
    await choose(CHECK);
    await ui.box(AVAILABLE);
    await ui.answer(AVAILABLE, false);
    await tileSays('available', READY);
    passed('the tile on the rail shows the update and does as the menu item');
  }

  // One that its publisher did not sign is not installed.
  feed.forge();
  await choose(install('99.0.0'));
  await ui.box(AVAILABLE);
  await ui.answer(AVAILABLE, true);
  await ui.box(NOT_INSTALLED);
  shot('not-installed');
  await ui.answer(NOT_INSTALLED, true);
  await itemSays(install('99.0.0'), true);
  if (!onWindows) assert.equal(updated(), false, 'a forged update was installed');
  feed.forge(false);
  passed('refuses a forged update and says so');

  // Installed while a message is being prepared: asked about before the app
  // closes. The page is made to say so; the rest is the app.
  await js(
    `const { fetch } = window;
     window.__inHand = true;
     window.fetch = (address, options) =>
       fetch(address, String(address).endsWith('/update_install_blocked')
         ? { ...options, body: JSON.stringify({ inHand: window.__inHand }) }
         : options);`
  );
  feed.hold('file');
  await choose(install('99.0.0'));
  await ui.box(AVAILABLE);
  await ui.answer(AVAILABLE, true);
  await itemSays(DOWNLOADING, false);
  if (signedIn) await tileSays('downloading', 'Updating. Downloading Dirac 99.0.0');
  feed.release();
  await ui.box(LOSES);
  await ui.answer(LOSES, false);
  if (onWindows) {
    await itemSays(install('99.0.0'), true);
    await js('window.__inHand = false');
    await choose(install('99.0.0'));
    await ui.box(AVAILABLE);
    await ui.answer(AVAILABLE, true);
  } else {
    await itemSays(RESTART, true);
    // The tile stays, to restart into the update; so after a reload too.
    if (signedIn) {
      await tileSays('restart', RESTART_TILE);
      await reload();
      await tileSays('restart', RESTART_TILE);
    }
    assert.ok(updated(), 'the update is not in place');
    const { looks } = feed;
    await sleep(EVERY * 1.5);
    assert.equal(feed.looks, looks, 'it looks for more with an update in place');
    // A click on the tile restarts, as the menu item does: after the
    // driver's answer, which the app's end would cut off.
    if (signedIn) {
      await js(
        `setTimeout(() => document.querySelector('[data-testid="update-tab"]').click(), 200)`
      );
    } else await choose(RESTART);
  }
  passed('asks before it closes over a message that would be lost');

  // The app ends, and the new one runs. On Windows the installer shows no
  // window of its own: the app's update window shows its progress.
  feed.offer = '0.0.1';
  const first = pid;
  const installerWindows = new Set();
  let updateWindow = false;
  await eventually(
    () => {
      windowsOf('Dirac-*-setup').forEach((title) => installerWindows.add(title));
      if (windowsOf('dirac-update').length > 0) updateWindow = true;
      const now = ui.pids(app);
      [pid] = now;
      return (now.length > 0 && !now.includes(first)) || undefined;
    },
    { timeout: 300_000, interval: 1_000, what: 'the updated app to run' }
  );
  await itemSays(CHECK, true);
  if (onWindows) {
    assert.deepEqual([...installerWindows], [], 'the installer showed a window');
    assert.ok(updateWindow, 'the update window was not seen');
    await eventually(
      () =>
        (windowsOf('dirac-update').length === 0 && installerFolders().length === 0) || undefined,
      { ...PATIENCE, what: 'the update window to close and remove the installer' }
    );
  }
  passed('installs it and starts again');
  console.log('PASS the desktop app looks for updates while it runs');
} catch (error) {
  shot('failure');
  console.log(`shown: ${JSON.stringify(ui.shown())}`);
  console.error(error);
  process.exitCode = 1;
} finally {
  await session.end().catch(() => undefined);
  platform.stop?.();
  ui.pids(app).forEach((left) => {
    try {
      process.kill(left);
    } catch {
      // Ended by now.
    }
  });
  driver?.kill();
  await feed.stop();
}
process.exit();
