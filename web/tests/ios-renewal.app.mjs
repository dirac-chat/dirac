// The iOS app leaves the screen while its session is being renewed: the
// homeserver has carried the renewal out and takes the refresh token no more,
// but its answer is still on its way (`support/tokenGate.mjs`). The app keeps
// the time iOS gives it until the answer is stored, and gives it back then;
// ended after that, it is signed in at its next start. With no renewal under
// way it is ready to be suspended as soon as its syncs have stopped.
//
// With IOS_TEST_WAKE (as for ios-push.app.mjs) and two accounts it also has
// the app take a push off the screen, once the time of leaving it is given
// back: the token runs out as the push's message was fetched, the brief sync
// after it sets the renewal off, and iOS has its answer before the renewal
// has its own. Ended after that, the app is signed in at its next start.
// IOS_TEST_CASES takes one of the two ("home", "push").
//
// It needs what ios.app.mjs needs, with one simulator (IOS_TEST_UDID), and
// runs on the Mac of the simulator itself: it reads the app's own log there.
/* eslint-disable no-console, no-await-in-loop */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { tokenGate } from './support/tokenGate.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const [account, other] = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_UDID: udid, IOS_TEST_APP: app, IOS_TEST_WAKE: wakeCommand } = process.env;
if (!homeserver || !account || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS, IOS_TEST_UDID and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const cases = (process.env.IOS_TEST_CASES ?? (wakeCommand ? 'home,push' : 'home')).split(',');
const bundleId = process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev';
const PATIENCE = { timeout: 120_000 };
// How long past the time the app takes to be ready to be suspended otherwise
// (some 13 s after it left) the answer is held, and by when it has to be there:
// iOS gives the app some 30 s.
const HELD_ON = 4000;
const HELD_AT_MOST = 26_000;
const READY = 'the app is ready to be suspended';
const LEFT = 'the app left the screen';
const GIVEN_BACK = 'the app needs no more time off the screen';
const TIME_UP = 'iOS gives the app no more time';

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
const until = (check, what, timeout = PATIENCE.timeout) =>
  eventually(async () => (await check()) || undefined, { timeout, what });
let data = '';
/** How often the app's log has said `what`. Asking where it is takes the Mac up to a second. */
const said = (what) => {
  data ||= execFileSync('xcrun', ['simctl', 'get_app_container', udid, bundleId, 'data'], {
    encoding: 'utf8',
  }).trim();
  return readFileSync(join(data, 'Library/Caches/dirac.log'), 'utf8').split(what).length - 1;
};
const ready = () => said(READY);

const mine = await device(homeserver, account);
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
  const usual = Date.now() - at;
  console.log(`ok: no renewal under way, ready after ${usual} ms`);
  assert.ok(usual + HELD_ON < HELD_AT_MOST, 'this Mac is too slow for the time iOS gives');
  await back();

  let release = () => undefined;
  // As iOS may end an app it suspended.
  const endedThen = async () => {
    await it.outside(async () => {
      await it.native('terminateApp', { bundleId });
      await it.native('launchApp', { bundleId });
    });
    await it.toPage();
    const { taken } = gate;
    await until(() => gate.taken > taken || gate.refused > 0, 'a request with the new token');
    if (!gate.refused) await sleep(10_000);
    assert.equal(gate.refused, 0, 'a spent refresh token was sent');
    assert.ok(await it.js('return !document.querySelector(arguments[0])', FORM), 'signed out');
    console.log('ok: ended then, it is signed in at its next start');
  };

  if (cases.includes('home')) {
    gate.hold = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const renewed = gate.renewed;
    gate.expire();
    await until(() => gate.renewed > renewed, 'a renewal');
    before = ready();
    at = Date.now();
    await home();
    while (Date.now() - at < usual + HELD_ON) {
      assert.equal(ready(), before, `ready ${Date.now() - at} ms after it left, too early`);
      await sleep(500);
    }
    const held = Date.now() - at;
    release();
    await until(() => ready() > before, 'the app to be ready once the renewal is stored', 10_000);
    console.log(`ok: held ${held} ms, ready ${Date.now() - at - held} ms after the answer`);
    await endedThen();
  }

  if (cases.includes('push')) {
    /** Says with the error whether the app still runs, and got its new token. */
    const stuck = (error) => {
      const apps = execFileSync('ps', ['-axo', 'stat,comm'], { encoding: 'utf8' })
        .split('\n')
        .filter((line) => line.includes('/Dirac'));
      throw new Error(
        `${error.message}; ${gate.taken} requests with the new token; ${apps.join('; ')}`
      );
    };
    assert.ok(wakeCommand && other, 'the push needs IOS_TEST_WAKE and a second account');
    const friend = await device(homeserver, other);
    const room = await friend.createRoom({ preset: 'private_chat', invite: [mine.userId] });
    await mine.join(room);
    await mine.put(`/user/${encodeURIComponent(mine.userId)}/account_data/m.direct`, {
      [friend.userId]: [room],
    });
    const child = spawn(wakeCommand, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, 'ready');
    // On GitHub's Macs none came from Apple.
    const token = randomBytes(32);
    child.stdin.write(`${JSON.stringify({ 'device-token': token.toString('base64') })}\n`);
    assert.equal((await lines.next()).value, 'token');
    // The homeserver keeps those of earlier runs, whose tags this app does not know.
    const pushkey = token.toString('hex');
    const { tag } = await until(
      async () => (await mine.get('/pushers')).pushers.find((one) => one.pushkey === pushkey)?.data,
      'the pusher'
    );
    await sleep(5000);
    before = ready();
    await home();
    await until(() => ready() > before, 'the time of leaving to be given back', 30_000);
    const event = await friend.send(room, 'Read me');
    gate.hold = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    const renewals = gate.renewed;
    gate.expireAfter = /\/rooms\/[^/]+\/messages$/;
    const timeUp = said(TIME_UP);
    at = Date.now();
    child.stdin.write(
      `${JSON.stringify({
        aps: { 'content-available': 1 },
        tag,
        room_id: room,
        event_id: event?.event_id ?? event,
        unread: 1,
      })}\n`
    );
    assert.equal((await lines.next()).value, '0', 'what the app answered iOS');
    const answered = Date.now() - at;
    assert.ok(gate.renewed > renewals, 'the push set no renewal off');
    // The app holds on to its time by itself: the login could live without,
    // had iOS not suspended the app yet.
    const givenBack = said(GIVEN_BACK);
    // Not longer: the app left some 25 s ago, and iOS ends its time after 27.
    // An app that does not wait gives it back a third of a second after the answer.
    await sleep(1000);
    assert.equal(said(TIME_UP), timeUp, 'iOS ended the time before the answer: nothing is shown');
    assert.equal(said(GIVEN_BACK), givenBack, 'the time was given back during the renewal');
    release();
    await until(() => said(GIVEN_BACK) > givenBack, 'the time to be given back', 5000).catch(stuck);
    // Not before: the app stood still once the debugger had let go of it. And it
    // is ended only then: iOS did not start it again otherwise.
    const gone = once(child, 'exit');
    child.stdin.end();
    await gone;
    console.log(`ok: iOS had its answer after ${answered} ms, the renewal ${Date.now() - at} ms`);
    await endedThen();
  }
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
