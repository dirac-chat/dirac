// Drives the Android app's process through what Android does to it, and
// checks that the backend is the process's own, one per process, whether an
// activity started it or not:
//
// - Back at the root keeps the process and the page;
// - an activity that replaces the one before in the same process (as after
//   the activity was destroyed while something else kept the process) gets
//   the window and the page back, on the same backend;
// - the shell starts the process without any activity, as a push does: the
//   backend starts with its accounts' sync paused and restores them; the
//   activity opened afterwards uses that backend (no second one, the
//   folder's lock held once), with every session intact;
// - `am kill` of the app in the background, and a removed task (a swipe
//   from Recents, which Android ends the process for), then a cold start.
//
// It prints how long a start without a window took, for the number of
// accounts in DIRAC_TEST_ACCOUNTS, all of which it signs in.
//
// Same needs as android.app.mjs: the test build installed on the device adb
// sees (ANDROID_SERIAL), its webview open to the suite, the homeserver
// reachable from the device, and the accounts. It clears the app's data
// first.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { _android as android } from 'playwright-core';
import { scrubber } from './support/scrub.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const { scrub } = scrubber(homeserver);
const PATIENCE = 90_000;

const adb = (...args) =>
  execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
const shell = (command) => adb('shell', command).trim();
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
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // eslint-disable-next-line no-await-in-loop
    await sleep(250);
  }
};
/** The app's own lines in the system log since it was last cleared. */
const log = () =>
  adb('logcat', '-d', '-v', 'brief')
    .split('\n')
    .filter((line) => line.includes('dirac_host_tauri'));
const activities = () =>
  shell('dumpsys activity activities')
    .split('\n')
    .filter((line) => line.includes(`${pkg}/.MainActivity`) && line.includes('Hist'));

const [phone] = await android.devices();
assert.ok(phone, 'no Android device');

/**
 * The app's page in the process running now, once it has loaded: the
 * newest one, as the page of an activity that went may still be closing.
 */
const attach = async () => {
  const current = await until("the app's process", () => Number(pid()));
  const page = await until("the page of the app's process", async () => {
    try {
      const webview = phone
        .webViews()
        .filter((view) => view.pkg() === pkg && view.pid() === current)
        .at(-1);
      if (!webview) return undefined;
      const pages = (await webview.page()).context().pages();
      const born = await Promise.all(
        pages.map((each) => each.evaluate(() => performance.timeOrigin).catch(() => 0))
      );
      const newest = pages[born.indexOf(Math.max(...born))];
      return Math.max(...born) > 0 ? newest : undefined;
    } catch {
      return undefined;
    }
  });
  await page.waitForFunction(() => document.readyState === 'complete', null, {
    timeout: PATIENCE,
  });
  return page;
};

/**
 * Runs protocol requests on a connection of the suite's own, which takes
 * the place of the page's: reload the page after it. `steps` is called with
 * each answer and returns the next request, or nothing to end.
 */
const requests = (page, first, steps) =>
  page.evaluate(
    async ({ request: opening, body }) => {
      // eslint-disable-next-line no-new-func
      const next = new Function('answer', 'n', body);
      const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
      return new Promise((resolve) => {
        let connection;
        let n = 0;
        const send = (request) => {
          n += 1;
          return invoke('plugin:dirac-host-tauri|send', {
            connection,
            messages: [{ t: 'req', id: n, ...request }],
          });
        };
        const channel = transformCallback((batch) => {
          const list = Array.isArray(batch) ? batch : batch?.message ?? [];
          [].concat(list).forEach((down) => {
            if (down?.t !== 'res' || down.id !== n) return;
            if (!down.ok) {
              resolve({ error: down.error });
              return;
            }
            const request = next(down.result, n);
            if (request) send(request);
            else resolve({ result: down.result });
          });
        });
        setTimeout(() => resolve({ error: 'no answer in 60 s' }), 60_000);
        invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` })
          .then((number) => {
            connection = number;
            return send(opening);
          })
          .catch((error) => resolve({ error: String(error) }));
      });
    },
    { request: first, body: steps }
  );

/** Signs `account` in through the backend, as the login screen does. */
const signIn = async (page, { user, password }) => {
  const steps = `
    if (n === 1) { globalThis.__pending = answer.account;
      return { account: answer.account, method: 'auth.discover', params: { server: ${JSON.stringify(
        homeserver
      )} } }; }
    if (n === 2) return { account: globalThis.__pending, method: 'auth.loginPassword',
      params: { server: ${JSON.stringify(homeserver)}, user: ${JSON.stringify(
    user
  )}, password: ${JSON.stringify(password)} } };
    return undefined;`;
  const answer = await requests(page, { method: 'accounts.beginLogin', params: {} }, steps);
  assert.ok(answer.result?.account, `signed in: ${JSON.stringify(answer.error)}`);
  return answer.result.account;
};

/** The accounts the page shows signed in, by the backend's registry. */
const signedIn = (page) =>
  page.evaluate(async () => {
    const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
    return new Promise((resolve) => {
      const channel = transformCallback((batch) => {
        const list = Array.isArray(batch) ? batch : batch?.message ?? [];
        [].concat(list).forEach((down) => {
          if (down?.t === 'snap' && down.sub === 1) {
            // A keyed stream: its items as a list, or by their keys.
            const data = down.data?.items ?? down.data;
            const items = Array.isArray(data) ? data : Object.values(data ?? {});
            resolve(
              items
                .map((item) => item?.value ?? item)
                .filter((item) => item?.phase === 'ready')
                .map((item) => item.userId)
            );
          }
        });
      });
      setTimeout(() => resolve(null), 30_000);
      invoke('plugin:dirac-host-tauri|connect', { channel: `__CHANNEL__:${channel}` }).then(
        (connection) =>
          invoke('plugin:dirac-host-tauri|send', {
            connection,
            messages: [{ t: 'sub', id: 1, stream: 'accounts', params: {} }],
          })
      );
    });
  });

/** The page shows the client of signed-in accounts, not the login screen. */
const showsClient = (page) =>
  page.waitForFunction(
    () =>
      !document.querySelector('input[name="usernameInput"]') &&
      document.body.innerText.trim().length > 0,
    null,
    { timeout: PATIENCE }
  );

/** Every account is signed in, on the backend the page reaches. */
const sessionsIntact = async (page, users) => {
  await showsClient(page);
  const shown = await until('the accounts', async () => {
    const ready = await signedIn(page);
    return ready?.length >= users.length && ready;
  });
  assert.deepEqual([...shown].sort(), [...users].sort(), 'the signed-in accounts');
  await page.reload();
};

const run = async () => {
  shell(`pm clear ${pkg}`);
  shell(`am start -n ${pkg}/.MainActivity`);
  let page = await attach();
  const users = [];
  // One after the other, as a person signs in.
  // eslint-disable-next-line no-restricted-syntax
  for (const account of accounts) users.push(await signIn(page, account)); // eslint-disable-line no-await-in-loop
  await page.reload();
  await sessionsIntact(page, users);
  console.log(`signed in ${users.length} account(s)`);

  // Back at the root: the task goes to the background, the process and the
  // page stay.
  const first = pid();
  shell('input keyevent KEYCODE_BACK');
  await sleep(2000);
  assert.equal(activities().length, 1, 'Back destroyed the activity');
  assert.equal(pid(), first, 'Back ended the process');
  shell(`am start -n ${pkg}/.MainActivity`);
  await sessionsIntact(page, users);
  console.log('Back, then open: same process, same page');

  // An activity that replaces the one before, in the same process: the
  // window comes back, on the same backend.
  adb('logcat', '-c');
  shell(`am start -n ${pkg}/.MainActivity -f 0x10008000`);
  await until('the window again', () =>
    log().some((line) => line.includes('the window is open again'))
  );
  assert.equal(pid(), first, 'replacing the activity ended the process');
  page = await attach();
  // The page of the activity that went is gone with it.
  await until('one page in the process', () => page.context().pages().length === 1, 15_000);
  await sessionsIntact(page, users);
  assert.ok(!log().some((line) => line.includes('in use')), 'a second opener of the folder');
  console.log('activity replaced: same process, window and sessions back');

  // Started without any activity, as for a push: then opened.
  shell(`am force-stop ${pkg}`);
  await until('the app stopped', () => !pid() && activities().length === 0);
  adb('logcat', '-c');
  const sent = Date.now();
  const broadcast = shell(`am broadcast -n ${pkg}/chat.dirac.backend.StartReceiver`);
  const answered = Date.now() - sent;
  assert.match(broadcast, /result=1/, broadcast);
  const restored = await until('the accounts restored without a window', () =>
    log().find((line) => line.includes('the accounts were restored without a window'))
  );
  assert.equal(activities().length, 0, 'an activity was created');
  const headless = pid();
  assert.ok(headless, 'the process ended');
  const took = restored.match(/took=(\S+)/)?.[1];
  assert.match(restored, new RegExp(`accounts=${users.length} ready=${users.length}`), restored);
  console.log(
    `start without a window, ${users.length} account(s): broadcast answered in ${answered} ms, accounts restored ${took} after the backend's start`
  );
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
  await sessionsIntact(page, users);
  assert.equal(pid(), headless, 'opening the app started another process');
  const lines = log();
  assert.equal(
    lines.filter((line) => line.includes('the backend keeps its data here')).length,
    1,
    'the backend was set up twice'
  );
  assert.ok(!lines.some((line) => line.includes('elsewhere than the app')), 'two folders');
  assert.ok(!lines.some((line) => line.includes('in use')), 'a second opener of the folder');
  console.log('opened after the start without a window: one backend, sessions intact');

  // Killed in the background, then a cold start.
  shell('input keyevent KEYCODE_HOME');
  await sleep(2000);
  shell(`am kill ${pkg}`);
  await until('the process to end', () => !pid());
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
  await sessionsIntact(page, users);
  console.log('am kill, then open: sessions intact');

  // A removed task (a swipe from Recents): Android ends the process.
  const task = shell('dumpsys activity activities').match(
    new RegExp(`Task\\{\\w+ #(\\d+)[^}]*A=\\d+:${pkg.replaceAll('.', '\\.')}`)
  )?.[1];
  assert.ok(task, 'the task');
  shell(`am stack remove ${task}`);
  await until('the process to end', () => !pid());
  shell(`am start -n ${pkg}/.MainActivity`);
  page = await attach();
  await sessionsIntact(page, users);
  console.log('task removed, then open: sessions intact');
};

try {
  await run();
  console.log('android lifecycle: ok');
} catch (error) {
  const failure = error instanceof Error ? error : new Error(String(error));
  console.error(scrub(failure.stack ?? failure.message));
  process.exitCode = 1;
} finally {
  await Promise.race([
    phone.close().catch(() => undefined),
    new Promise((resolve) => {
      setTimeout(resolve, 10_000).unref();
    }),
  ]);
}
process.exit(process.exitCode ?? 0);
