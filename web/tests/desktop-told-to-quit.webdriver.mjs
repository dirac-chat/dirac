/* eslint-disable no-await-in-loop, no-console */
// The system tells the desktop app to end (SIGTERM on Linux: the user logs
// out, the machine shuts down) while the session is being renewed: the
// homeserver has carried the renewal out and takes the refresh token no more,
// but its answer is still on its way (`support/tokenGate.mjs`). The app ends
// once the answer is stored, and the account is signed in at the next
// start. With no renewal under way it ends at once, and told a second
// time as well. On Linux, under an X display.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { device } from './support/homeserver.mjs';
import { nativeUi } from './support/nativeUi.mjs';
import { installRawLink } from './support/rawLink.mjs';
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

/** Commands on a connection of the suite's own; the account is the first's. */
const commands = async (steps) => {
  const failed = await session.executeAsync(
    `(${installRawLink})();
     const [steps, done] = arguments;
     let send; let account; let at = 0;
     const next = () => {
       if (at === steps.length) return done(null);
       const [method, params, scoped] = steps[at];
       return send({ t: 'req', id: at + 1, method, params, ...(scoped ? { account } : {}) });
     };
     window.__diracRawLink((down) => {
       if (down.t !== 'res' || down.id !== at + 1) return;
       if (!down.ok) { done(steps[at][0] + ': ' + down.error?.code); return; }
       account = down.result?.account ?? account;
       at += 1;
       next();
     }).then((link) => { send = link.send; next(); }, (error) => done(String(error)));`,
    steps
  );
  assert.equal(failed, null);
  await session.execute('location.reload()');
};

/** How the backend has the account: `ready`, and what it wants of the user. */
const standing = (userId) =>
  session.executeAsync(
    `(${installRawLink})();
     const [user, done] = arguments;
     let last = 'not there';
     const items = {};
     const look = (value) => {
       if (!value || typeof value !== 'object') return;
       if (value.phase && value.userId === user) items[user] = value;
       Object.values(value).forEach(look);
     };
     setTimeout(() => done(last), 15000);
     window.__diracRawLink((down) => {
       if (down.sub !== 1) return;
       look(down);
       if (items[user]) last = [items[user].phase, items[user].attention].filter(Boolean).join(', ');
     }).then((link) => link.send({ t: 'sub', id: 1, stream: 'accounts', params: {} }));`,
    userId
  );
const signedIn = /^ready(, (verify|recover))?$/;

const { userId } = await device(homeserver, account);
const gate = await tokenGate(homeserver, { strictRefresh: true });
const underWay = async () => {
  let release = () => {};
  gate.hold = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const before = gate.renewed;
  gate.expire();
  await until(() => gate.renewed > before, 'a renewal', 90_000);
  return release;
};
const told = async (pid, within, what) => {
  const at = Date.now();
  process.kill(pid, 'SIGTERM');
  await until(() => !running(), what, within);
  await session.end().catch(() => undefined);
  return Date.now() - at;
};

try {
  let pid = await start();
  await commands([
    ['accounts.beginLogin', {}],
    ['auth.discover', { server: gate.url }, true],
    [
      'auth.loginPassword',
      { server: gate.url, user: account.user, password: account.password },
      true,
    ],
  ]);
  assert.match(await standing(userId), signedIn);
  console.log(
    `ok: ends at once with nothing to wait for (${await told(pid, 10_000, 'the end')} ms)`
  );

  pid = await start();
  const release = await underWay();
  const at = Date.now();
  process.kill(pid, 'SIGTERM');
  while (Date.now() - at < HELD) {
    assert.ok(running(), `it ended after ${Date.now() - at} ms, with the renewal under way`);
    await sleep(200);
  }
  release();
  await until(() => !running(), 'the end once the renewal is stored', 10_000);
  const ended = Date.now() - at;
  await session.end().catch(() => undefined);

  pid = await start();
  const after = await standing(userId);
  console.log(
    `a renewal under way: ended after ${ended} ms, the account is ${after}, ` +
      `${gate.refused} refused renewals, ${gate.taken} requests with the new token`
  );
  assert.match(after, signedIn);
  assert.equal(gate.refused, 0);
  assert.ok(gate.taken > 0);
  console.log('ok: waits for the renewal under way, and the login lives');

  const never = await underWay();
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
