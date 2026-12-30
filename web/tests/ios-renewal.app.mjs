// The iOS app leaves the screen while its session is being renewed: the
// homeserver has carried the renewal out and takes the refresh token no more,
// but its answer is still on its way (`support/tokenGate.mjs`). The app keeps
// the time iOS gives it until the answer is stored, and gives it back then;
// ended after that, it is signed in at its next start. With no renewal under
// way it is ready to be suspended as soon as its syncs have stopped.
//
// It needs what ios.app.mjs needs, with one simulator (IOS_TEST_UDID), and
// runs on the Mac of the simulator itself: it reads the app's own log there.
/* eslint-disable no-console, no-await-in-loop */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { tokenGate } from './support/tokenGate.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_UDID: udid, IOS_TEST_APP: app } = process.env;
if (!homeserver || !account || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS, IOS_TEST_UDID and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const bundleId = process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev';
const PATIENCE = { timeout: 120_000 };
// Past the time the app takes to be ready to be suspended otherwise (some 13 s
// after it left), and within what iOS gives it (some 30 s).
const HELD = 20_000;
const READY = 'the app is ready to be suspended';
const LEFT = 'the app left the screen';

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = (check, what, timeout = PATIENCE.timeout) =>
  eventually(async () => (await check()) || undefined, { timeout, what });
/** How often the app's log has said `what`. */
const said = (what) => {
  const data = execFileSync('xcrun', ['simctl', 'get_app_container', udid, bundleId, 'data'], {
    encoding: 'utf8',
  }).trim();
  return readFileSync(join(data, 'Library/Caches/dirac.log'), 'utf8').split(what).length - 1;
};
const ready = () => said(READY);

await device(homeserver, account);
const gate = await tokenGate(homeserver, { strictRefresh: true });
const it = await iosApp({
  url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
  udid,
  bundleId,
  port: 8101,
  app,
  derivedData: process.env.IOS_TEST_DERIVED_DATA,
});
const home = async () => {
  const before = said(LEFT);
  await it.outside(() => it.native('pressButton', { name: 'home' }));
  await until(() => said(LEFT) > before, 'the app to leave the screen', 10_000);
};
const back = async () => {
  await it.native('activateApp', { bundleId });
  await it.toPage();
};
const FORM = 'input[name="usernameInput"]';

try {
  await it.toPage();
  await it.waitFor(FORM, 'the login page');
  await it.js('location.hash = arguments[0]', `#/login/${encodeURIComponent(gate.url)}/`);
  await until(
    () =>
      it.js(
        `return !!document.querySelector(arguments[1]) &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
        gate.url,
        FORM
      ),
    "the homeserver's login form"
  );
  await it.type(FORM, account.user);
  await it.type('input[name="passwordInput"]', account.password);
  await it.click('button[type="submit"]');
  await until(() => it.js('return !document.querySelector(arguments[0])', FORM), 'the client');
  // iOS asks about notifications after the first sign-in, over the app: Home
  // would only take the question away.
  await it.outside(() =>
    until(() => it.session.command('GET', '/alert/text').catch(() => undefined), "iOS's question")
  );
  await it.native('alert', { action: 'accept', buttonLabel: 'Allow' });
  await sleep(5000);

  let before = ready();
  let at = Date.now();
  await home();
  await until(() => ready() > before, 'the app to be ready to be suspended', 30_000);
  console.log(`ok: no renewal under way, ready after ${Date.now() - at} ms`);
  await back();

  let release = () => undefined;
  gate.hold = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const renewed = gate.renewed;
  gate.expire();
  await until(() => gate.renewed > renewed, 'a renewal');
  before = ready();
  at = Date.now();
  await home();
  while (Date.now() - at < HELD) {
    assert.equal(ready(), before, `ready after ${Date.now() - at} ms, with the renewal under way`);
    await sleep(500);
  }
  const held = Date.now() - at;
  release();
  await until(() => ready() > before, 'the app to be ready once the renewal is stored', 10_000);
  console.log(`ok: held ${held} ms, ready ${Date.now() - at - held} ms after the answer`);

  // As iOS may end an app it suspended.
  await it.outside(async () => {
    await it.native('terminateApp', { bundleId });
    await it.native('launchApp', { bundleId });
  });
  await it.toPage();
  const taken = gate.taken;
  await until(() => gate.taken > taken, 'a request with the new token');
  await sleep(10_000);
  assert.equal(gate.refused, 0, 'a spent refresh token was sent');
  assert.ok(await it.js('return !document.querySelector(arguments[0])', FORM), 'signed out');
  console.log('ok: ended then, it is signed in at its next start');
} catch (error) {
  if (process.env.IOS_TEST_SCREENSHOTS) {
    execFileSync('xcrun', [
      ...['simctl', 'io', udid, 'screenshot'],
      join(process.env.IOS_TEST_SCREENSHOTS, 'failed.png'),
    ]);
  }
  throw error;
} finally {
  gate.close();
  await it.end().catch(() => undefined);
}
process.exit(0);
