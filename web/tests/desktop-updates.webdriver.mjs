/* eslint-disable no-await-in-loop */
// The desktop app looking for updates, against a feed and a signing key made
// for the run: what it asks and answers in its window, in a browser tab and
// in the small window of the tray's menu, the looks it makes by itself, and
// an update installed from each of them (`UPDATE_FROM`). The menus, windows
// and message boxes are the real ones. See the README for the build it
// takes, and what it needs.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { desktopPlatform } from './support/desktopPlatform.mjs';
import { desktopSettings } from './support/desktopSettings.mjs';
import { device, goOnUnverified } from './support/homeserver.mjs';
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
/**
 * Where the update is taken in this run: `window`, which goes through every
 * answer there first, `tab` or `tray`, the last with no view of the app open
 * and nobody signed in.
 */
const from = process.env.UPDATE_FROM ?? 'window';
assert.ok(['window', 'tab', 'tray'].includes(from), `UPDATE_FROM=${from}`);
/** The browser for the tab: a Playwright server, or one with a debugging port that the app opens itself. */
const {
  PW_WS: browserServer,
  TAB_BROWSER: browserPort,
  DIRAC_TEST_OPENED_URLS: opened,
} = process.env;
if (from === 'tab' && !(homeserver && account && (browserPort || (browserServer && opened)))) {
  console.log(
    'skipped: a tab takes an account, and PW_WS with DIRAC_TEST_OPENED_URLS or TAB_BROWSER'
  );
  process.exit(0);
}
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

if (!onWindows) {
  // Where the app looks whether anything shows its tray icon, this does.
  const { startTray } = /** @type {any} */ (await import('./support/notificationServer.mjs'));
  await startTray?.();
}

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
const LOOKING = 'Checking for updates…';
const UP_TO_DATE = 'Dirac is up to date';
const NO_ANSWER = 'Could not check for updates';
const NOT_INSTALLED = 'Could not install the update';
const LOSES = 'Restart before the message is sent?';
const available = (version) => `Dirac ${version} is available`;
/** What the app asks or answers about updates, by its title. */
const ANSWER =
  /^(Checking for updates…|Dirac is up to date|Dirac .+ is available|Could not |Downloading Dirac |Installing Dirac |Restart )/;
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
/**
 * Chooses the check with the feed held back. A look of the app's own that
 * began just then would be held too, and with it the item. Resolves with the
 * looks there were before.
 */
const checkHeld = async () => {
  for (let tries = 1; ; tries += 1) {
    feed.hold('feed');
    const { looks } = feed;
    try {
      ui.choose(pid, CHECK);
      return looks;
    } catch (error) {
      if (tries === 5) throw error;
      feed.release();
      await sleep(1_500);
    }
  }
};

// What a page of the app shows of a question, and its buttons: no first, yes
// last.
const READ = `
  const asked = document.querySelector('[data-testid="app-question"]');
  return asked && asked.getClientRects().length ? {
    title: asked.querySelector('h2').textContent,
    text: asked.innerText,
    buttons: [...asked.querySelectorAll('button')].map((one) => one.innerText.trim()),
  } : null;`;
const PRESS = `
  const buttons = [...document.querySelectorAll('[data-testid="app-question"] button')];
  buttons[arguments[0] ? buttons.length - 1 : 0].click();`;
/** The app's window, by its page. */
const inWindow = { read: () => js(READ), press: (yes) => js(PRESS, yes) };
/** The small window of the tray's menu, on the screen. */
const SMALL = 440;
const small = {
  read: () => {
    const title = ui.windows().find((one) => ANSWER.test(one) && ui.width(one) === SMALL);
    return title ? { title } : null;
  },
  press: async (yes) => ui.pressSmall((await small.read()).title, yes),
};
/** The system's message boxes. */
const boxesUp = () =>
  ui.shown().filter((title) => ANSWER.test(title) && (onWindows || ui.width(title) !== SMALL));

/** Waits until `view` shows `title`, and nothing else does. */
const says = async (view, title, timeout = 20_000) => {
  let seen;
  await eventually(
    async () => {
      seen = await view.read();
      return seen?.title === title || undefined;
    },
    { timeout, what: `"${title}"` }
  ).catch((error) => {
    throw new Error(`${error.message}; it shows ${JSON.stringify(seen)}`);
  });
  assert.deepEqual(boxesUp(), [], 'a box of the system came');
  if (view !== small) assert.equal(small.read(), null, 'the small window came');
  return /** @type {{ title: string, text: string, buttons: string[] }} */ (seen);
};
const saysNothing = (view, title) =>
  eventually(async () => (await view.read())?.title !== title || undefined, {
    ...PATIENCE,
    what: `"${title}" to close`,
  });
const answer = async (view, title, yes) => {
  await says(view, title);
  await view.press(yes);
  await saysNothing(view, title);
};
/**
 * Whether the app's window is on the screen. On Windows its update window has
 * the same title, and is another program's.
 */
const windowUp = () => (onWindows ? windowsOf('Dirac') : ui.windows()).includes('Dirac');
const hideWindow = async () => {
  await choose('Hide to Tray');
  await eventually(() => !windowUp() || undefined, { ...PATIENCE, what: 'the window to hide' });
};
const nothingShows = async (view) => {
  assert.equal(await view.read(), null, 'a look of the app itself shows something');
  assert.deepEqual(boxesUp(), [], 'a look of the app itself shows something');
};
/** The app looks by itself `times` more times, and shows nothing. */
const silentLooks = async (times, view = inWindow) => {
  const before = feed.looks;
  await eventually(
    async () => {
      await nothingShows(view);
      return feed.looks >= before + times || undefined;
    },
    { timeout: (times + 1) * EVERY * 1.5, interval: 500, what: 'the app looks by itself' }
  );
  await sleep(2_000);
  await nothingShows(view);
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
const PRESS_TILE = `document.querySelector('[data-testid="update-tab"]').click();`;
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
  // The form is drawn anew when the homeserver has answered.
  const type = (css, text) =>
    eventually(async () => session.type(await find(css), text).then(() => true), {
      ...PATIENCE,
      what: `typing in ${css}`,
    });
  await type('input[name="usernameInput"]', user);
  await type('input[name="passwordInput"]', password);
  await session.click(await find('button[type="submit"]'));
  await find('[data-testid="account-tab"]');
};

const CHANGES = [
  '### Writing messages',
  '- Text in **bold** and `code`, and [a page](https://dirac.chat/).',
  '- <img src="x" onerror="window.__ran = true"> stays text.',
].join('\n');

/** Everything the app answers, asked for in the menu while its window is on the screen. */
const inItsWindow = async () => {
  await silentLooks(1);
  passed('looks at its start and again by itself, without a word when there is nothing');

  // Asked for, it answers.
  const before = await checkHeld();
  await says(inWindow, LOOKING);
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
  await says(inWindow, UP_TO_DATE);
  shot('up-to-date');
  // With the answer open the item looks for nothing. The app has just looked
  // by itself, and does not again while this is found out.
  const own = feed.looks;
  await eventually(() => feed.looks > own || undefined, {
    timeout: EVERY * 2,
    interval: 500,
    what: 'a look while the answer is open',
  });
  await itemSays(CHECK, true);
  const answered = feed.looks;
  await choose(CHECK);
  await sleep(1_000);
  assert.equal(feed.looks, answered, 'a look with the answer open');
  await answer(inWindow, UP_TO_DATE, false);
  await itemSays(CHECK, true);
  passed('says that it is up to date, in the same dialog');

  await feed.stop();
  await choose(CHECK);
  await says(inWindow, NO_ANSWER);
  shot('no-answer');
  await answer(inWindow, NO_ANSWER, false);
  await itemSays(CHECK, true);
  const down = Date.now();
  while (Date.now() < down + EVERY * 1.5) {
    await nothingShows(inWindow);
    await sleep(1_000);
  }
  await feed.start();
  passed('says why it could not look, and only when asked');

  // Found by itself: it asks, once for each version.
  feed.changes = CHANGES;
  feed.offer = '98.0.0';
  const offered = await says(inWindow, available('98.0.0'), EVERY * 3);
  assert.deepEqual(offered.buttons, ['Later', 'Install']);
  const notes = await js(
    `const shown = document.querySelector('[data-testid="app-question"] [role="region"]');
     return [shown.querySelectorAll('img').length, window.__ran ?? null, shown.innerText,
       ...['h3', 'strong', 'code', 'a'].map((one) => shown.querySelector(one)?.textContent)];`
  );
  assert.deepEqual(notes.slice(0, 2), [0, null], 'the notes are more than text');
  assert.ok(notes[2].includes('<img src="x"'), notes[2]);
  assert.deepEqual(notes.slice(3), ['Writing messages', 'bold', 'code', 'a page']);
  shot('available');
  await itemSays(install('98.0.0'), true);
  // The question holds nothing up.
  const open = feed.looks;
  await eventually(() => feed.looks >= open + 2 || undefined, {
    timeout: EVERY * 4,
    interval: 500,
    what: 'looks while the question is open',
  });
  const chosen = feed.looks;
  await choose(install('98.0.0'));
  await sleep(1_000);
  assert.equal(feed.looks, chosen, 'a look while the question is open');
  await answer(inWindow, available('98.0.0'), false);
  await silentLooks(2);
  await itemSays(install('98.0.0'), true);
  passed('asks about an update once, keeps it in the menu, and looks on meanwhile');

  // Asked for again it is there at once; a newer one that the look behind it
  // finds takes its place, and is what an answer then counts for.
  feed.offer = '98.5.0';
  feed.hold('feed');
  await choose(install('98.0.0'));
  await says(inWindow, available('98.0.0'), 3_000);
  feed.release();
  await says(inWindow, available('98.5.0'));
  await answer(inWindow, available('98.5.0'), false);
  feed.offer = '99.0.0';
  await says(inWindow, available('99.0.0'), EVERY * 3);
  await answer(inWindow, available('99.0.0'), false);
  await silentLooks(1);
  await itemSays(install('99.0.0'), true);
  passed('offers it again at once, and a newer one in the same dialog');

  // The page stands still: the system's box asks, and an answer there is one.
  const still = js('const until = Date.now() + 25000; while (Date.now() < until);');
  await sleep(1_500);
  await choose(install('99.0.0'));
  await ui.box(available('99.0.0'), 15_000);
  shot('page-stands-still');
  await ui.answer(available('99.0.0'), false);
  await still;
  await sleep(1_000);
  await nothingShows(inWindow);
  await itemSays(install('99.0.0'), true);
  // The page is broken: what it held is gone from the screen.
  await js(`document.getElementById('root').remove();
    document.getElementById('portalContainer')?.remove();`);
  await choose(install('99.0.0'));
  await ui.box(available('99.0.0'), 15_000);
  await ui.answer(available('99.0.0'), false);
  await reload();
  passed('asks in a box of the system when the page does not show the question');

  if (signedIn) {
    await signIn(homeserver, account);
    const settings = desktopSettings({ js });
    const button = () =>
      js(
        `const b = document.querySelector('[data-setting="updates"] button');
         return b && [b.innerText.trim(), !b.disabled];`
      );
    const buttonSays = (label, enabled) =>
      eventually(
        async () => {
          const found = await button();
          return (found?.[0] === label && found[1] === enabled) || undefined;
        },
        { ...PATIENCE, what: `the button "${label}" in Settings` }
      );
    await settings.open('About');
    await buttonSays(install('99.0.0'), true);
    if (shots) writeFileSync(join(shots, 'settings.png'), await session.screenshot());
    await settings.press(install('99.0.0'));
    await says(inWindow, available('99.0.0'));
    if (shots) writeFileSync(join(shots, 'in-settings.png'), await session.screenshot());
    await answer(inWindow, available('99.0.0'), false);
    await buttonSays(install('99.0.0'), true);
    passed('the button in Settings does as the menu item');
    await settings.close();

    // The tile under Settings at the top of the rail: there from the page's
    // load, named by the version, and a click does what the menu item does.
    await reload();
    await tileSays('available', READY);
    await js(PRESS_TILE);
    await says(inWindow, available('99.0.0'));
    if (shots) writeFileSync(join(shots, 'window.png'), await session.screenshot());
    await answer(inWindow, available('99.0.0'), false);
    await tileSays('available', READY);
    // Gone once a look finds nothing newer, back as soon as one finds it.
    feed.offer = '0.0.1';
    await choose(install('99.0.0'));
    await answer(inWindow, UP_TO_DATE, false);
    await tileSays(null);
    feed.offer = '99.0.0';
    await choose(CHECK);
    await answer(inWindow, available('99.0.0'), false);
    await tileSays('available', READY);
    passed('the tile on the rail shows the update and does as the menu item');
  }
};

/** An update its publisher did not sign: refused, and said so in `view`. */
const refusesForged = async (view, ask) => {
  feed.forge();
  // What is offered at once is the update the app has seen; the look behind
  // it finds the forged one.
  const { looks } = feed;
  await ask();
  await says(view, available('99.0.0'));
  await eventually(() => feed.looks > looks || undefined, { ...PATIENCE, what: 'the look' });
  await sleep(1_000);
  await answer(view, available('99.0.0'), true);
  await says(view, NOT_INSTALLED, PATIENCE.timeout);
  shot('not-installed');
  await answer(view, NOT_INSTALLED, false);
  await itemSays(install('99.0.0'), true);
  if (!onWindows) assert.equal(updated(), false, 'a forged update was installed');
  feed.forge(false);
  // The app has it from the feed as it is now before it is taken again.
  const { looks: since } = feed;
  await ask();
  await says(view, available('99.0.0'));
  await eventually(() => feed.looks > since || undefined, { ...PATIENCE, what: 'a look since' });
  await sleep(1_000);
  await answer(view, available('99.0.0'), false);
  passed('refuses a forged update and says so');
};

/** The update taken in the window while a message is being prepared, up to its restart. */
const fromTheWindow = async () => {
  await refusesForged(inWindow, () => choose(install('99.0.0')));
  // Asked about before the app closes. The page is made to say so; the rest
  // is the app.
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
  await answer(inWindow, available('99.0.0'), true);
  await itemSays(DOWNLOADING, false);
  if (!onWindows) await says(inWindow, 'Downloading Dirac 99.0.0…');
  if (signedIn) await tileSays('downloading', 'Updating. Installing Dirac 99.0.0');
  feed.release();
  await says(inWindow, LOSES, PATIENCE.timeout);
  shot('loses');
  await answer(inWindow, LOSES, false);
  if (onWindows) {
    await itemSays(install('99.0.0'), true);
    await js('window.__inHand = false');
    await choose(install('99.0.0'));
    await answer(inWindow, available('99.0.0'), true);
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
    if (signedIn) await js(`setTimeout(() => { ${PRESS_TILE} }, 200)`);
    else await choose(RESTART);
  }
  passed('asks before it closes over a message that would be lost');
};

/** The update taken in the tray's menu with no view open: nothing but the small window shows. */
const fromTheTray = async () => {
  await hideWindow();
  for (let tries = 1; ; tries += 1) {
    const since = Date.now();
    await checkHeld();
    await says(small, LOOKING);
    if (tries === 1) shot('small-looking');
    const held = Date.now() - since;
    feed.release();
    // The app waits 30 s for the feed. On a slow computer finding the window
    // and taking its picture can take as long.
    if (held < 25_000 || tries === 3) break;
    console.log(`the feed was held back for ${held} ms: once more`);
    await eventually(async () => [UP_TO_DATE, NO_ANSWER].includes((await small.read())?.title), {
      ...PATIENCE,
      what: 'an answer to the first look',
    });
    await small.press(false);
    await eventually(async () => (await small.read()) === null, {
      ...PATIENCE,
      what: 'the small window to close',
    });
    await itemSays(CHECK, true);
  }
  await says(small, UP_TO_DATE);
  shot('small-up-to-date');
  assert.equal(windowUp(), false, "the app's window came");
  await answer(small, UP_TO_DATE, false);
  await feed.stop();
  await choose(CHECK);
  await says(small, NO_ANSWER);
  shot('small-no-answer');
  await answer(small, NO_ANSWER, false);
  await feed.start();
  // Found by itself while nothing is open, it only names itself in the menu.
  feed.changes = CHANGES;
  feed.offer = '99.0.0';
  await eventually(() => item()?.label === install('99.0.0') || undefined, {
    timeout: EVERY * 3,
    interval: 1_000,
    what: 'the update in the menu',
  });
  await nothingShows(small);
  await choose(install('99.0.0'));
  await says(small, available('99.0.0'));
  await sleep(500);
  shot('small-available');
  // Chosen again, it is the same one.
  await choose(install('99.0.0'));
  await sleep(1_000);
  assert.equal(ui.windows().filter((title) => ANSWER.test(title)).length, 1, 'two at once');
  await answer(small, available('99.0.0'), false);
  await refusesForged(small, () => choose(install('99.0.0')));
  assert.equal(windowUp(), false, "the app's window came");
  passed("answers the tray's menu in its small window while no view is open");
  await choose(install('99.0.0'));
  await says(small, available('99.0.0'));
  await small.press(true);
};

/** When the page was built that the app serves its tabs. */
const servedTo = (page) =>
  page.evaluate(async () => (await (await fetch('/web-build.json')).json()).builtAt);

/** The update taken in a browser tab while the window is away. Resolves with the tab. */
const fromATab = async () => {
  const me = await device(homeserver, account);
  const name = `Updates ${Date.now().toString(36)}`;
  const roomId = await me.createRoom({ name });
  await signIn(homeserver, account);
  const settings = desktopSettings({ js });
  await settings.open('Desktop App');
  const { chromium } = await import('playwright-core');
  const newTab = async () => {
    const before = opened && existsSync(opened) ? readFileSync(opened, 'utf8').length : 0;
    await settings.press('Open Dirac in your browser');
    // Where the system would ask about the certificate, the app does first.
    await eventually(
      async () => {
        if (await js(`return !!document.querySelector('[data-testid="browser-https-question"]')`)) {
          await js(
            `[...document.querySelectorAll('[data-testid="browser-https-question"] button')]
               .find((one) => one.innerText.trim() === 'Not Now')?.click()`
          );
        }
        return browserPort
          ? (await fetch(`http://127.0.0.1:${browserPort}/json/version`)).ok
          : readFileSync(opened, 'utf8').length > before || undefined;
      },
      { ...PATIENCE, what: 'the browser to open' }
    );
    if (browserPort) {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${browserPort}`);
      const tabs = () => browser.contexts().flatMap((context) => context.pages());
      return eventually(() => tabs().find((one) => /\.localhost/.test(one.url())), {
        ...PATIENCE,
        what: 'the tab',
      });
    }
    const browser = await chromium.connect(/** @type {string} */ (browserServer));
    const page = await browser.newPage();
    await page.goto(readFileSync(opened, 'utf8').trim().split('\n').pop());
    return page;
  };
  const page = await newTab();
  page.on('console', (one) => one.type() === 'error' && console.log(`tab: ${one.text()}`));
  await goOnUnverified(page);
  await settings.close();
  const room = page.locator(`[data-room-id="${roomId}"]`).first();
  await room.waitFor(PATIENCE);
  await room.click();
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click(PATIENCE);
  await page.keyboard.type('half a sentence');
  await hideWindow();

  feed.changes = CHANGES;
  feed.offer = '99.0.0';
  const tab = {
    read: () => page.evaluate(`(() => { ${READ} })()`),
    press: (yes) =>
      page.evaluate(`((...args) => { ${PRESS.replace('arguments', 'args')} })(${yes})`),
  };
  const updateTile = page.getByTestId('update-tab');
  await updateTile.waitFor({ timeout: EVERY * 3 });
  await nothingShows(tab);
  assert.equal(windowUp(), false);
  await updateTile.click();
  await says(tab, available('99.0.0'));
  assert.equal(windowUp(), false, "the app's window came");
  if (shots) {
    await page.screenshot({ path: join(shots, 'tab.png') });
    const size = page.viewportSize();
    if (size) {
      await page.setViewportSize({ width: 320, height: 640 });
      await page.screenshot({ path: join(shots, 'tab-320.png') });
      await page.setViewportSize(size);
    }
  }
  await page.keyboard.press('Escape');
  await saysNothing(tab, available('99.0.0'));
  await refusesForged(tab, () => updateTile.click());
  assert.equal(windowUp(), false, "the app's window came");
  passed('asks and answers in the tab the tile was pressed in, and nowhere else');
  // A tab names no version and no address: what it sends besides counts for nothing.
  await updateTile.click();
  await says(tab, available('99.0.0'));
  const build = await servedTo(page);
  await page.evaluate(() => {
    const seen = new Set();
    Object.assign(window, { seenMeanwhile: seen });
    const look = () => {
      const stage = document.querySelector('[data-testid="app-restart"]');
      if (stage) seen.add(stage.textContent);
      if (/not running|cannot reach|went wrong/i.test(document.body.innerText)) {
        seen.add(`an error: ${document.body.innerText.slice(0, 200)}`);
      }
      sessionStorage.setItem('seen-meanwhile', JSON.stringify([...seen]));
    };
    setInterval(look, 100);
  });
  await tab.press(true);
  return { page, composer, tab, build };
};

let tabLeft;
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
  await nothingShows(inWindow);
  if (from === 'window') {
    await inItsWindow();
    await fromTheWindow();
  } else if (from === 'tray') await fromTheTray();
  else tabLeft = await fromATab();

  // The app ends, and the new one runs. On Windows the installer shows no
  // window of its own: the app's update window shows its progress.
  feed.offer = '0.0.1';
  const first = pid;
  const installerWindows = new Set();
  let updateWindow = false;
  let mainCame = false;
  await eventually(
    () => {
      if (from !== 'window' && windowUp()) mainCame = true;
      windowsOf('Dirac-*-setup').forEach((title) => installerWindows.add(title));
      if (windowsOf('dirac-update').length > 0) updateWindow = true;
      const now = ui.pids(app);
      [pid] = now;
      return (now.length > 0 && !now.includes(first)) || undefined;
    },
    { timeout: 300_000, interval: 1_000, what: 'the updated app to run' }
  );
  await itemSays(CHECK, true);
  if (from === 'window') {
    await eventually(() => windowUp() || undefined, { ...PATIENCE, what: 'the window to be back' });
  } else {
    await sleep(8_000);
    assert.equal(mainCame || windowUp(), false, 'the window that was hidden came');
    assert.equal(small.read(), null, 'the small window came back');
  }
  if (tabLeft) {
    const { page, composer, tab, build } = tabLeft;
    await eventually(
      async () =>
        (await page.getByTestId('app-restart').count()) === 0 &&
        (await composer.innerText()).trim() === 'half a sentence',
      { ...PATIENCE, what: 'the tab to go on with what was typed in it' }
    );
    const seen = JSON.parse(
      await page.evaluate(() => sessionStorage.getItem('seen-meanwhile') ?? '[]')
    );
    assert.ok(seen.includes('Dirac is restarting…'), `the tab said ${JSON.stringify(seen)}`);
    assert.deepEqual(
      seen.filter((one) => one.startsWith('an error')),
      []
    );
    // What the app asked before is over, and the page is the new app's own.
    await eventually(async () => (await tab.read()) === null || undefined, {
      ...PATIENCE,
      what: 'the dialog to be gone',
    });
    const now = await servedTo(page);
    assert.ok(build && now, 'the app does not name its page');
    const reloaded = await page.evaluate(() => !('seenMeanwhile' in window));
    assert.equal(reloaded, now !== build, `the tab runs ${build}, the app has ${now}`);
    console.log(`the page the app serves is ${now === build ? 'the same' : 'another'}`);
    // Nothing is left of the update, and the room is there.
    await page.getByTestId('update-tab').waitFor({ state: 'detached', timeout: 30_000 });
    await page.getByText('set the room name').first().waitFor(PATIENCE);
    assert.equal(await page.getByTestId('not-loaded').count(), 0, 'part of the page is missing');
    if (shots) await page.screenshot({ path: join(shots, 'tab-after.png') });
    passed('the tab goes on by itself once the app is back, with what was typed in it');
  }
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
  console.log(`PASS the desktop app updates itself from its ${from}`);
} catch (error) {
  shot('failure');
  console.log(`shown: ${JSON.stringify(ui.windows())}, ${JSON.stringify(ui.shown())}`);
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
