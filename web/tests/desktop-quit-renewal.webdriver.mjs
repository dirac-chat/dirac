/* eslint-disable no-await-in-loop, no-console */
// Quit in the tray's menu while the session is being renewed: the homeserver
// has carried the renewal out and takes the refresh token no more, but its
// answer is still on its way (`support/tokenGate.mjs`). The app takes its
// window away at once and ends once the answer is stored, and the account is
// signed in at the next start. On Windows the same with an update that waits
// for the renewal before it starts its installer, and is quit there.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { desktopPlatform } from './support/desktopPlatform.mjs';
import { renewalUnderWay, SIGNED_IN, signInThrough, standing } from './support/desktopRenewal.mjs';
import { device } from './support/homeserver.mjs';
import { nativeUi } from './support/nativeUi.mjs';
import { tokenGate } from './support/tokenGate.mjs';
import { startUpdateFeed } from './support/updateFeed.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const identifier = process.env.DIRAC_APP_IDENTIFIER ?? 'chat.dirac.dev';
const config = process.env.XDG_CONFIG_HOME ?? process.env.APPDATA;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const onWindows = process.platform === 'win32';
if (!app || !config || !homeserver || !account) {
  console.log(
    'skipped: DIRAC_APP, XDG_CONFIG_HOME (or APPDATA), DIRAC_TEST_HOMESERVER and an account are needed'
  );
  process.exit(0);
}
const HELD = 12_000;
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = (check, what, timeout = 60_000) =>
  eventually(async () => (await check()) || undefined, { timeout, what });

// The update: a program that does nothing, where its installer would be.
const feed = onWindows
  ? await startUpdateFeed(readFileSync(join(process.env.SystemRoot ?? '', 'System32/whoami.exe')))
  : undefined;
if (feed) {
  Object.assign(process.env, {
    DIRAC_TEST_UPDATE_FEED: feed.url,
    DIRAC_TEST_UPDATE_KEY: feed.key,
    DIRAC_TEST_UPDATE_EVERY_SECS: '600',
  });
}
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
  const { startTray } = /** @type {any} */ (await import('./support/notificationServer.mjs'));
  await startTray?.();
  const port = Number(process.env.WEBDRIVER_PORT ?? 4444);
  const native = process.env.WEBKIT_DRIVER ?? '/usr/bin/WebKitWebDriver';
  driver = spawn(
    'tauri-driver',
    ['--port', port, '--native-port', port + 1, '--native-driver', native].map(String),
    { stdio: ['ignore', 'inherit', 'inherit'] }
  );
  origin = `http://127.0.0.1:${port}`;
  await until(
    async () => (await fetch(`${origin}/status`).catch(() => undefined))?.ok,
    'tauri-driver'
  );
}

const ui = /** @type {any} */ (nativeUi());
const platform = desktopPlatform(identifier);
/** Whether the app's window is on the screen; on Windows an update's has the same title. */
const windowUp = (pid) =>
  onWindows
    ? execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowTitle; exit 0`,
        ],
        { encoding: 'utf8' }
      ).trim() === 'Dirac'
    : ui.windows().includes('Dirac');
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** @type {any} */
let session;
const start = async () => {
  session = await platform.start(webdriver(origin), app);
  await until(
    () => session.execute('return !!document.querySelector("input, button")'),
    "the app's page"
  );
  return ui.pids(app)[0];
};
/** Quits in the menu, lets the answer through after a while, and starts again. */
const quit = async (pid, release, what) => {
  const at = Date.now();
  ui.choose(pid, 'Quit');
  const chosen = Date.now();
  if (what === 'quit') {
    await until(() => !windowUp(pid), 'the window to go', 5000);
    console.log(`the window is gone ${Date.now() - chosen} ms after Quit`);
  }
  let endedEarly = 0;
  while (Date.now() - chosen < HELD && !endedEarly) {
    if (!running(pid)) endedEarly = Date.now() - chosen;
    await sleep(100);
  }
  release();
  await until(() => !running(pid), 'the end once the renewal is stored', 15_000);
  console.log(
    `${what}: ${
      endedEarly ? `ENDED EARLY, ${endedEarly}` : `ended ${Date.now() - chosen}`
    } ms after Quit (${chosen - at} ms to choose it)`
  );
  await session.end().catch(() => undefined);
  // The installer may have started all the same: its window opens the app again.
  await sleep(what === 'update' ? 20_000 : 1000);
  ui.pids(app).forEach((other) => process.kill(other));
  await until(() => ui.pids(app).length === 0, 'every copy to end', 15_000);

  gate.taken = 0;
  const next = await start();
  const after = await standing(session, userId);
  console.log(
    `${what}: the account is ${after}, ${gate.refused} refused renewals, ` +
      `${gate.taken} requests with the new token`
  );
  assert.match(after, SIGNED_IN);
  assert.equal(gate.refused, 0);
  assert.ok(gate.taken > 0);
  assert.equal(endedEarly, 0);
  return next;
};

const { userId } = await device(homeserver, account);
const gate = await tokenGate(homeserver, { strictRefresh: true });
let failed;
try {
  let pid = await start();
  await signInThrough(session, gate.url, account);
  assert.match(await standing(session, userId), SIGNED_IN);

  assert.ok(windowUp(pid));
  pid = await quit(pid, await renewalUnderWay(gate), 'quit');
  console.log('ok: quit during a renewal, the window goes at once and the login lives');

  if (feed) {
    feed.offer = '99.0.0';
    await session.executeAsync(
      `const done = arguments[arguments.length - 1];
       window.__TAURI_INTERNALS__.invoke('updates_choose').then(() => done(null), (e) => done(String(e)));`
    );
    const asked = `[...document.querySelectorAll('[data-testid="app-question"] button')]`;
    await until(
      () =>
        session.execute(
          `return /99\\.0\\.0 is available/.test(document.querySelector('[data-testid="app-question"]')?.innerText ?? '')`
        ),
      'the question about the update'
    );
    const release = await renewalUnderWay(gate);
    await session.execute(`${asked}.at(-1).click()`);
    await until(() => feed.downloads > 0, 'the download');
    await until(() => !windowUp(pid), "the update's window in the place of the app's", 30_000);
    await sleep(4000);
    assert.ok(running(pid), 'the update did not wait for the renewal');
    await quit(pid, release, 'update');
    console.log('ok: quit while an update waits for a renewal, the login lives');
  }
} catch (error) {
  console.error(error);
  failed = error;
} finally {
  gate.close();
  await session?.end().catch(() => undefined);
  driver?.kill();
}
process.exit(failed ? 1 : 0);
