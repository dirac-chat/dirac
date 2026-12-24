/* eslint-disable no-await-in-loop */
// What the desktop app asks before its window goes or it ends: the first
// time the window is closed, and before a quit that would lose a message
// being prepared. Asked in the page while the window is on the screen, in
// the small window while it is away, and in a box of the system when the
// page does not answer: closing the window always works. An end that the
// system asks for waits for no answer. On Linux, under an X display.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeUi } from './support/nativeUi.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';
import { askWindowToClose } from './support/x11.mjs';

const app = process.env.DIRAC_APP;
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const config = process.env.XDG_CONFIG_HOME;
if (!app || !config) {
  console.log('skipped: DIRAC_APP and XDG_CONFIG_HOME are needed');
  process.exit(0);
}
const shots = process.env.DESKTOP_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 60_000 };
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const CLOSING = 'Keep Dirac running in the background?';
const NO_TRAY = 'Quit Dirac?';
const QUITTING = 'Quit before the message is sent?';

mkdirSync(join(config, identifier), { recursive: true });
writeFileSync(
  join(config, identifier, 'desktop-settings.json'),
  JSON.stringify({
    closeToTrayEnabled: true,
    closeWarningSeen: false,
    closeToTrayToastSeen: true,
    proxyUrl: null,
    callsDisabled: false,
  })
);

// Where the app looks whether anything shows its tray icon, this does.
const { startTray } = /** @type {any} */ (await import('./support/notificationServer.mjs'));
await startTray?.();

const port = Number(process.env.WEBDRIVER_PORT ?? 4444);
const origin = `http://127.0.0.1:${port}`;
const startDriver = async () => {
  const started = spawn(
    'tauri-driver',
    [
      ...['--port', port, '--native-port', port + 1],
      ...['--native-driver', process.env.WEBKIT_DRIVER ?? '/usr/bin/WebKitWebDriver'],
    ].map(String),
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
  await eventually(async () => (await fetch(`${origin}/status`)).ok, {
    ...PATIENCE,
    what: 'tauri-driver',
  });
  return started;
};
let driver = await startDriver();

const ui = /** @type {any} */ (nativeUi());
const passed = (what) => console.log(`ok: ${what}`);
/** @type {any} */
let session;
const js = (script, ...args) => session.execute(script, ...args);
const start = async () => {
  session = await webdriver(origin).session({
    browserName: 'wry',
    'tauri:options': { application: app },
  });
  await eventually(() => js('return document.querySelector("input, button") && true'), {
    ...PATIENCE,
    what: "the app's page",
  });
  const [pid] = ui.pids(app);
  assert.ok(pid, 'the app does not run');
  return pid;
};
const asked = () =>
  js(
    `const asked = document.querySelector('[data-testid="app-question"]');
     return asked && [asked.querySelector('h2').textContent,
       ...[...asked.querySelectorAll('button')].map((one) => one.innerText.trim())];`
  );
const inThePage = async (...expected) => {
  let seen;
  await eventually(
    async () => {
      seen = await asked();
      return JSON.stringify(seen) === JSON.stringify(expected) || undefined;
    },
    { timeout: 15_000, what: `"${expected[0]}" in the page` }
  ).catch((error) => {
    throw new Error(`${error.message}; it shows ${JSON.stringify(seen)}`);
  });
  assert.equal(ui.up(expected[0]), false, 'asked twice');
};
const press = async (name) => {
  await js(
    `[...document.querySelectorAll('[data-testid="app-question"] button')]
       .find((one) => one.innerText.trim() === arguments[0]).click()`,
    name
  );
};
const nothingAsked = () =>
  eventually(async () => (await asked()) === null || undefined, {
    ...PATIENCE,
    what: 'the question to close',
  });
const close = () => askWindowToClose(ui.idOf('Dirac'));
const windowUp = () => ui.windows().includes('Dirac');
const until = (check, what) => eventually(() => check() || undefined, { ...PATIENCE, what });
const picture = async (name) => {
  if (shots) writeFileSync(join(shots, `${name}.png`), await session.screenshot());
};
const preparing = (pending) =>
  session.executeAsync(
    `window.__TAURI_INTERNALS__.invoke('set_sends_in_hand', { pending: arguments[0] })
       .then(arguments[1], arguments[1]);`,
    pending
  );

try {
  let pid = await start();
  await until(windowUp, 'the window');
  await close();
  await inThePage(CLOSING, 'Cancel', 'Quit', 'Hide to Tray');
  await picture('closing');
  await press('Cancel');
  await nothingAsked();
  assert.ok(windowUp());
  passed('asks in its window the first time that is closed');

  // The page stands still.
  await js(
    `setTimeout(() => { const until = Date.now() + 20000; while (Date.now() < until); }, 300);`
  );
  await sleep(500);
  await close();
  await ui.box(CLOSING, 12_000);
  await ui.answer(CLOSING, false);
  assert.ok(windowUp());
  await until(() => js('return true'), 'the page to go on');
  await nothingAsked();
  // It showed the question, and broke after that: closed again, it is asked anew.
  await close();
  await inThePage(CLOSING, 'Cancel', 'Quit', 'Hide to Tray');
  await js(`document.getElementById('root').remove();
    document.getElementById('portalContainer')?.remove();`);
  await close();
  await ui.box(CLOSING, 12_000);
  await ui.answer(CLOSING, true);
  await until(() => !windowUp(), 'the window to hide');
  passed('closes with a page that does not answer');

  ui.choose(pid, 'Show');
  await until(windowUp, 'the window to come back');
  await js('setTimeout(() => location.reload(), 0)');
  await until(() => js('return !!document.querySelector("input, button")'), 'the reload');
  await preparing(true);
  ui.choose(pid, 'Quit');
  await inThePage(QUITTING, 'Cancel', 'Quit anyway');
  await picture('quitting');
  await press('Cancel');
  await nothingAsked();
  await close();
  await until(() => !windowUp(), 'the window to hide without a question');
  ui.choose(pid, 'Quit');
  await ui.box(QUITTING);
  assert.equal(ui.width(QUITTING), 440, 'not the small window');
  assert.equal(windowUp(), false, "the app's window came");
  ui.pressSmall(QUITTING, false);
  await until(() => !ui.up(QUITTING), 'the small window to close');
  assert.deepEqual(ui.pids(app), [pid]);
  ui.choose(pid, 'Quit');
  await ui.box(QUITTING);
  await sleep(500);
  ui.pressSmall(QUITTING, true);
  await until(() => ui.pids(app).length === 0, 'the app to end');
  passed('asks before a quit that loses a message, in its small window when it is away');

  await session.end().catch(() => undefined);
  pid = await start();
  await until(windowUp, 'the window');
  await preparing(true);
  ui.choose(pid, 'Quit');
  await inThePage(QUITTING, 'Cancel', 'Quit anyway');
  process.kill(pid, 'SIGTERM');
  const told = Date.now();
  await eventually(() => ui.pids(app).length === 0 || undefined, {
    timeout: 10_000,
    what: 'the app to end with a question open',
  });
  passed(`ends when the system says so, with a question open (${Date.now() - told} ms)`);

  // A desktop without tray icons: closing the window quits, and says so once.
  await session.end().catch(() => undefined);
  driver.kill();
  await sleep(1_000);
  process.env.DIRAC_TEST_NO_TRAY = '1';
  driver = await startDriver();
  pid = await start();
  await until(windowUp, 'the window');
  await close();
  await inThePage(NO_TRAY, 'Cancel', 'Quit');
  await picture('no-tray');
  await press('Cancel');
  await nothingAsked();
  assert.deepEqual(ui.pids(app), [pid]);
  await sleep(500);
  await close();
  await until(() => ui.pids(app).length === 0, 'the app to end at the second close');
  passed('says once that closing quits where there is no tray icon');
  console.log('PASS the desktop app asks before it leaves');
} catch (error) {
  console.log(`shown: ${JSON.stringify(ui.windows())}`);
  console.error(error);
  process.exitCode = 1;
} finally {
  await session?.end().catch(() => undefined);
  driver.kill();
}
process.exit();
