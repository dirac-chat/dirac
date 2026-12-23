// What the desktop app's own window, tray and end do on Linux, through its
// webview (tauri-driver) and its tray menu: nobody is signed in.
//
// Run as `desktop` is, in an X screen and a session bus of its own (`Xvfb`,
// `dbus-run-session`) with `xdotool` and `gdbus`, with fresh XDG folders. No
// account and no homeserver.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { nativeUi } from './support/nativeUi.mjs';
import { startTray } from './support/notificationServer.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';
import { askWindowToClose } from './support/x11.mjs';

const app = process.env.DIRAC_APP;
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const config = process.env.XDG_CONFIG_HOME;
if (!app || !config || process.platform !== 'linux') {
  console.log('skipped: DIRAC_APP and XDG_CONFIG_HOME are needed, on Linux');
  process.exit(0);
}
const PATIENCE = { timeout: 40_000 };
const QUESTION = 'Quit before the message is sent?';
const wd = webdriver(process.env.WEBDRIVER_URL ?? 'http://127.0.0.1:4444');
const ui = nativeUi();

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

/** Starts the app, and waits until its page is up. */
const start = async () => {
  const session = await wd.session({
    browserName: 'wry',
    'tauri:options': { application: app },
  });
  await eventually(
    // The sign-in, with a homeserver that answers or without.
    () => session.execute(`return !!document.querySelector('#root button')`),
    { ...PATIENCE, what: 'the sign-in' }
  );
  return { session, pid: Math.min(...ui.pids(app)) };
};
const runs = (pid) => ui.pids(app).includes(pid);
/** The process that shows the page of the app `pid`. */
const pageOf = (pid) => {
  const [page] = execFileSync('pgrep', ['-P', String(pid), '-f', 'WebKitWebProcess'], {
    encoding: 'utf8',
  }).split('\n');
  return Number(page);
};
const holdMessage = (session) =>
  session.executeAsync(
    `const done = arguments[arguments.length - 1];
     window.__TAURI_INTERNALS__.invoke('set_sends_in_hand', { pending: true }).then(done, done);`
  );
/** Quits from the tray menu: whether the app ends without a question. */
const quits = async (pid) => {
  ui.choose(pid, 'Quit');
  await eventually(() => !runs(pid) || ui.up(QUESTION), { ...PATIENCE, what: 'an answer to Quit' });
  return !ui.up(QUESTION);
};

/** The app's windows on the screen. */
const windows = () => {
  try {
    return execFileSync(
      process.env.XDOTOOL ?? 'xdotool',
      ['search', '--onlyvisible', '--name', '^Dirac'],
      { encoding: 'utf8' }
    )
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
};
/** Closes the window: whether the app goes on, hidden in the tray. */
const closes = async (pid) => {
  await askWindowToClose(windows()[0]);
  await eventually(() => windows().length === 0, { ...PATIENCE, what: 'the window to close' });
  // An app that quits takes its window along a moment before it ends.
  await eventually(() => !runs(pid), { timeout: 10_000 }).catch(() => undefined);
  return runs(pid);
};
const trayInSettings = (session) =>
  session.executeAsync(
    `const done = arguments[arguments.length - 1];
     window.__TAURI_INTERNALS__.invoke('get_desktop_settings')
       .then((settings) => done(settings.traySupported), done);`
  );

/** @type {any} */
let current;
/** @type {any} */
let tray;
const checkClosing = async () => {
  // Nothing shows the tray icon: a hidden window would have no way back.
  const own = await startTray();
  await own?.release();
  current = await start();
  if (!own) {
    console.log('closing: not checked without a tray, this session has one');
  } else {
    assert.equal(await trayInSettings(current.session), false);
    assert.equal(await closes(current.pid), false, 'the window hid in a tray nobody sees');
    await current.session.end().catch(() => undefined);
    current = await start();
  }

  // A panel that comes while the app runs, and goes again.
  tray = await startTray();
  assert.ok(await closes(current.pid), 'the app quit although its tray icon is shown');
  execFileSync(app, [], { stdio: 'ignore', timeout: 60_000 });
  await eventually(() => windows().length > 0, { ...PATIENCE, what: 'the window back' });
  assert.equal(await trayInSettings(current.session), true);
  if (tray) {
    await tray.release();
    tray = undefined;
    assert.equal(await closes(current.pid), false, 'the window hid once the tray was gone');
  }
  await current.session.end().catch(() => undefined);
  console.log('ok: the window hides only where the tray icon is shown');
};

const run = async () => {
  // While the page is preparing a message, Quit asks: it would be lost.
  current = await start();
  await holdMessage(current.session);
  assert.equal(await quits(current.pid), false, 'Quit did not ask while a message was in hand');
  await ui.answer(QUESTION, false);
  assert.ok(runs(current.pid), 'the app quit although the question was declined');
  // The page starts anew, and nothing is in its hands.
  await current.session.execute('window.diracEarlier = true; location.reload();');
  await eventually(
    () =>
      current.session.execute(
        `return !window.diracEarlier && !!document.querySelector('#root button')`
      ),
    { ...PATIENCE, what: 'the page to be loaded again' }
  );
  assert.ok(await quits(current.pid), 'Quit asked for a message of the page before');
  await current.session.end().catch(() => undefined);

  // The same once the page's process ended on its own.
  current = await start();
  await holdMessage(current.session);
  const page = pageOf(current.pid);
  process.kill(page, 'SIGKILL');
  await eventually(
    () => {
      const now = pageOf(current.pid);
      return now && now !== page;
    },
    { ...PATIENCE, what: "another process for the app's page" }
  );
  assert.ok(await quits(current.pid), 'Quit asked for a message that went with its page');
  await current.session.end().catch(() => undefined);
  console.log('ok: Quit asks only for a message the page still has');

  await checkClosing();
};

let code = 0;
try {
  await run();
  console.log('desktop shell: ok');
} catch (error) {
  code = 1;
  console.error(error);
  console.error('boxes shown:', ui.shown());
  if (process.env.DIRAC_APP_LOG) {
    console.error(readFileSync(process.env.DIRAC_APP_LOG, 'utf8').slice(-3_000));
  }
}
tray?.close();
await current?.session.end().catch(() => undefined);
process.exit(code);
