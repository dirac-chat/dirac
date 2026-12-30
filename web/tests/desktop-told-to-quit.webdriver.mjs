/* eslint-disable no-await-in-loop, no-console */
// The system tells the desktop app to end (SIGTERM on Linux: the user logs
// out, the machine shuts down) while the session is being renewed: the
// homeserver has carried the renewal out and takes the refresh token no more,
// but its answer is still on its way (`support/tokenGate.mjs`). The app takes
// its window away at once and ends once the answer is stored, and the account
// is signed in at the next start. With no renewal under way it ends at once,
// and told a second time as well. On Linux, under an X display.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { renewalUnderWay, SIGNED_IN, signInThrough, standing } from './support/desktopRenewal.mjs';
import { device } from './support/homeserver.mjs';
import { nativeUi } from './support/nativeUi.mjs';
import { tokenGate } from './support/tokenGate.mjs';
import { eventually, webdriver } from './support/webdriver.mjs';

const app = process.env.DIRAC_APP;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!app || !homeserver || !account) {
  console.log('skipped: DIRAC_APP, DIRAC_TEST_HOMESERVER and an account are needed');
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const HELD = 8000;
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = (check, what, timeout = PATIENCE.timeout) =>
  eventually(async () => (await check()) || undefined, { timeout, what });

const port = Number(process.env.WEBDRIVER_PORT ?? 4444);
const origin = `http://127.0.0.1:${port}`;
const driver = spawn(
  'tauri-driver',
  [
    ...['--port', port, '--native-port', port + 1],
    ...['--native-driver', process.env.WEBKIT_DRIVER ?? '/usr/bin/WebKitWebDriver'],
  ].map(String),
  { stdio: ['ignore', 'inherit', 'inherit'] }
);
await until(
  async () => (await fetch(`${origin}/status`).catch(() => undefined))?.ok,
  'tauri-driver'
);

const ui = /** @type {any} */ (nativeUi());
const running = () => ui.pids(app).length > 0;
/** @type {any} */
let session;
const start = async () => {
  session = await webdriver(origin).session({
    browserName: 'wry',
    'tauri:options': { application: app },
  });
  await until(
    () => session.execute('return !!document.querySelector("input, button")'),
    "the app's page"
  );
  return ui.pids(app)[0];
};

const { userId } = await device(homeserver, account);
const gate = await tokenGate(homeserver, { strictRefresh: true });
const told = async (pid, within, what) => {
  const at = Date.now();
  process.kill(pid, 'SIGTERM');
  await until(() => !running(), what, within);
  await session.end().catch(() => undefined);
  return Date.now() - at;
};

try {
  let pid = await start();
  await signInThrough(session, gate.url, account);
  assert.match(await standing(session, userId), SIGNED_IN);
  console.log(
    `ok: ends at once with nothing to wait for (${await told(pid, 10_000, 'the end')} ms)`
  );

  pid = await start();
  const release = await renewalUnderWay(gate);
  const at = Date.now();
  assert.ok(ui.windows().includes('Dirac'));
  process.kill(pid, 'SIGTERM');
  await until(() => !ui.windows().includes('Dirac'), 'the window to go', 3000);
  while (Date.now() - at < HELD) {
    assert.ok(running(), `it ended after ${Date.now() - at} ms, with the renewal under way`);
    await sleep(200);
  }
  release();
  await until(() => !running(), 'the end once the renewal is stored', 10_000);
  const ended = Date.now() - at;
  await session.end().catch(() => undefined);

  pid = await start();
  const after = await standing(session, userId);
  console.log(
    `a renewal under way: ended after ${ended} ms, the account is ${after}, ` +
      `${gate.refused} refused renewals, ${gate.taken} requests with the new token`
  );
  assert.match(after, SIGNED_IN);
  assert.equal(gate.refused, 0);
  assert.ok(gate.taken > 0);
  console.log('ok: waits for the renewal under way, and the login lives');

  const never = await renewalUnderWay(gate);
  process.kill(pid, 'SIGTERM');
  await sleep(2000);
  assert.ok(running(), 'it did not wait');
  console.log(`ok: told twice it ends at once (${await told(pid, 3000, 'the end')} ms)`);
  never();
} finally {
  gate.close();
  driver.kill();
}
process.exit(0);
