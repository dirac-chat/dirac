// Notifications of the iOS app on one simulator, from the homeserver to the
// screen: the permission asked after the first sign-in, a pusher for the
// account, what a push shows and does not say, no banner for the room in
// front, the number on the icon, a tap that opens the room (also one that
// starts the app), a notification that goes once its room was read on another
// device, and no pusher after the log-out.
//
// The homeserver posts to the real push gateway, run beside it
// (scripts/test-push-gateway.mjs), whose stand-in for Apple lists what it
// takes; this suite hands each to the simulator, as Apple would to a device.
// The app is a debug build made with that gateway's address
// (DIRAC_TEST_PUSH_URL). A simulator runs no app for a push; with
// IOS_TEST_WAKE, which starts support/iosWake.py on the app, the suite also has
// it take pushes off the screen. See the README.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const {
  IOS_TEST_IPHONE: udid,
  IOS_TEST_APP: app,
  IOS_TEST_PUSH_CAPTURES: captures,
  IOS_TEST_WAKE: wakeCommand,
  IOS_TEST_SCREENSHOTS: shots,
} = process.env;
if (!homeserver || accounts.length < 2 || !udid || !app || !captures) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, IOS_TEST_IPHONE, IOS_TEST_APP and IOS_TEST_PUSH_CAPTURES are needed'
  );
  process.exit(0);
}
const bundleId = process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev';
if (shots) mkdirSync(shots, { recursive: true });
// Failure output names no homeserver, account, room or token.
const { scrub } = scrubber(homeserver);

const PATIENCE = { timeout: 60_000 };
const BANNER = `//*[@name="NotificationShortLookView" or @name="NotificationCell"]`;
const ICON = `//XCUIElementTypeIcon[@name="Dirac Dev"]`;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const it = await iosApp({
  url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
  udid,
  bundleId,
  port: Number(process.env.IOS_TEST_PORT ?? 8102),
  app,
  derivedData: process.env.IOS_TEST_DERIVED_DATA,
});
const shot = async (name) => {
  if (shots) writeFileSync(join(shots, `${name}.png`), await it.screenshot());
};

/** What Apple took so far, and which of it the simulator got. */
let taken = (await (await fetch(captures)).json()).length;
/** The next push that `wanted` picks, once it came; handed to the simulator, with those before it. */
const deliver = async (what, wanted) => {
  let found;
  await eventually(
    async () => {
      const new_ = await (await fetch(`${captures}?from=${taken}`)).json();
      for (const push of new_) {
        taken += 1;
        // simctl takes only a push that shows something, and runs no app for one.
        if (push.payload.aps.alert) {
          await it.native('pushNotification', { bundleId, payload: push.payload });
        }
        if (wanted(push)) {
          found = push;
          return true;
        }
      }
      return undefined;
    },
    { ...PATIENCE, what }
  );
  return found;
};
const told = (eventId) =>
  deliver('the push of a message', ({ payload }) => payload.event_id === eventId);

const describe = async (element) =>
  it.session.command('GET', `/element/${element}/attribute/label`).catch(() => '');
/** The notifications on the screen, as they read. */
const banners = async () => Promise.all((await it.onScreen(BANNER)).map(describe));
const bannerShows = () =>
  eventually(async () => (await banners())[0], {
    ...PATIENCE,
    what: 'a notification on the screen',
  });

/**
 * How many stacks of notifications iOS lists (an app's own are one): its
 * Notification Center, looked into from its Home Screen.
 */
const listed = async () => {
  await it.outside(() =>
    it.native('dragFromToForDuration', { duration: 0.2, fromX: 60, fromY: 2, toX: 60, toY: 700 })
  );
  await sleep(1_500);
  const count = (await it.onScreen(BANNER)).length;
  await it.native('pressButton', { name: 'home' });
  await sleep(1_000);
  return count;
};

/** Has the app take pushes as iOS would let it, off the screen. */
const waker = async () => {
  const child = spawn(wakeCommand, { shell: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'ready');
  return {
    wake: async ({ payload }) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      assert.equal((await lines.next()).value, '0');
    },
    end: () => child.stdin.end(),
  };
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const chat = async (name) => {
    const roomId = await me.createRoom({ name, preset: 'private_chat', invite: [friend.userId] });
    await friend.join(roomId);
    return roomId;
  };
  const talk = await chat('Talk');
  const plans = await chat('Plans');
  // A room of several, where by Dirac's own rules only a mention notifies.
  const crowd = await chat('Crowd');
  await me.put(`/user/${encodeURIComponent(me.userId)}/account_data/m.direct`, {
    [friend.userId]: [talk, plans],
  });

  await it.toPage();
  await it.waitFor('input[name="usernameInput"]', 'the first login page');
  await it.js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      it.js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
        homeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await it.type('input[name="usernameInput"]', accounts[0].user);
  await it.type('input[name="passwordInput"]', accounts[0].password);
  await it.click('button[type="submit"]');
  await it.waitFor(`[data-room-id="${talk}"]`, 'the room list');

  const asked = await it.outside(() =>
    eventually(() => it.session.command('GET', '/alert/text').catch(() => undefined), {
      ...PATIENCE,
      what: "iOS's question",
    })
  );
  assert.match(asked, /Notifications/);
  await shot('1-asked');
  await it.native('alert', { action: 'accept', buttonLabel: 'Allow' });
  await it.toPage();
  const pusher = await eventually(async () => (await me.get('/pushers')).pushers[0], {
    ...PATIENCE,
    what: 'a pusher on the homeserver',
  });
  assert.equal(pusher.app_id, `${bundleId}.ios`);
  assert.match(pusher.pushkey, /^[0-9a-f]{64,}$/);
  const { tag, url, ...said } = pusher.data;
  assert.ok(tag && url);
  assert.deepEqual(said, { format: 'event_id_only', environment: 'sandbox' });
  console.log('ok: asked once after the sign-in, and the account has its pusher');

  // The room in front shows its message itself; another room's shows over the app.
  await it.clickText(`[data-room-id="${talk}"] *`, 'Talk');
  await it.waitFor('[data-testid="room-title"]');
  await sleep(1_000);
  await told(await friend.send(talk, 'are you there'));
  await sleep(3_000);
  assert.deepEqual(await banners(), []);
  await told(await friend.send(crowd, 'anyone here'));
  await sleep(5_000);
  assert.deepEqual(await banners(), []);
  await it.toPage();
  await told(await friend.send(plans, 'a secret plan'));
  const over = await bannerShows();
  await shot('2-over-the-app');
  assert.match(over, /New message or invitation/);
  assert.doesNotMatch(over, /secret|Plans|Talk/);
  console.log(
    'ok: a push shows over the app without what it says, but not for the room in front, nor what does not notify'
  );

  await it.native('pressButton', { name: 'home' });
  await sleep(8_000);
  await told(await friend.send(plans, 'and more of it'));
  await bannerShows();
  await shot('3-home');
  // The homeserver's own count, by the account's push rules: the crowd too.
  await eventually(
    async () => {
      const [icon] = await it.onScreen(ICON);
      const says =
        icon &&
        (await it.session.command('GET', `/element/${icon}/attribute/value`).catch(() => ''));
      return /\b2\b/.test(says ?? '');
    },
    { ...PATIENCE, what: 'a 2 on the icon' }
  );
  await eventually(async () => (await banners()).length === 0, {
    ...PATIENCE,
    what: 'the banner to go',
  });
  await told(await friend.send(plans, 'tap this'));
  await bannerShows();
  await it.session.click((await it.onScreen(BANNER))[0]);
  await it.toPage();
  const title = (name) =>
    eventually(
      () =>
        it.js(
          `return document.querySelector('[data-testid="room-title"]')?.innerText.trim() === arguments[0]`,
          name
        ),
      { ...PATIENCE, what: `${name} open` }
    );
  await title('Plans');
  console.log('ok: at home a push shows and counts on the icon, and a tap opens its room');

  await it.native('terminateApp', { bundleId });
  await told(await friend.send(talk, 'start the app'));
  await bannerShows();
  await shot('4-ended');
  await it.session.click((await it.onScreen(BANNER))[0]);
  await it.toPage();
  await title('Talk');
  await shot('5-started');
  console.log('ok: a tap that starts the app opens its room');

  const readElsewhere = async (roomId, eventId) => {
    await me.post(
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      {}
    );
    return deliver('the push of the count', ({ payload }) => !payload.event_id);
  };
  /** Leaves the app until it has stopped its own sync. */
  const goHome = async () => {
    await it.outside(() => it.native('pressButton', { name: 'home' }));
    await sleep(14_000);
  };
  const comeBack = async () => {
    await it.native('activateApp', { bundleId });
    await it.toPage();
    await sleep(2_000);
  };
  const left = async (count, what) => {
    await eventually(async () => (await listed()) === count, { ...PATIENCE, what });
  };
  if (wakeCommand) {
    const app_ = await waker();
    await goHome();
    // What does not notify by Dirac's rules shows, and goes as soon as the app
    // may look; what does stays.
    const plain = await told(await friend.send(crowd, 'still nobody'));
    await left(1, 'the notification of the crowd');
    await app_.wake(plain);
    await left(0, 'no notification of the crowd');
    await comeBack();
    await goHome();
    const secret = await friend.send(plans, 'one more plan');
    await app_.wake(await told(secret));
    await left(1, "the chat's notification");
    await comeBack();
    await goHome();
    await left(1, "the chat's notification still");
    await app_.wake(await readElsewhere(plans, secret));
    await left(0, 'no notification left');
    app_.end();
    await comeBack();
    console.log('ok: off the screen the app takes away what does not notify or was read elsewhere');
  }

  // What the app could not tidy then goes when it opens.
  await goHome();
  const last = await friend.send(plans, 'read me elsewhere');
  await told(last);
  await left(1, 'the notification');
  await readElsewhere(plans, last);
  await it.native('activateApp', { bundleId });
  await it.toPage();
  await sleep(5_000);
  await left(0, 'no notification left');
  await it.native('activateApp', { bundleId });
  await it.toPage();
  console.log('ok: a notification read elsewhere goes when the app opens');

  const pushers = (count, what) =>
    eventually(async () => (await me.get('/pushers')).pushers.length === count, {
      ...PATIENCE,
      what,
    });
  if (await it.js(`return !document.querySelector('[data-testid="account-tab"]')`)) {
    await it.click('[aria-label="Back"]');
  }
  await it.click('[data-testid="account-tab"]');
  await it.clickText('[data-settings-menu] button *', 'Notifications');
  await it.waitFor('[data-setting="notifyHere"]');
  await sleep(1_000);
  await shot('6-settings');
  await it.click('[data-setting="notifyHere"] [role="switch"]');
  await pushers(0, 'no pusher while notifications are off');
  await it.click('[data-setting="notifyHere"] [role="switch"]');
  await pushers(1, 'the pusher again');
  console.log('ok: the switch in Settings takes the pusher away and brings it back');
  await it.click('[aria-label="All settings"]');
  await sleep(1_000);
  await it.js(
    `Array.from(document.querySelectorAll('[data-settings-menu] button'))
       .find((button) => button.innerText.trim().startsWith('Log out')).click()`
  );
  await it.clickText('[data-testid="logout-dialog"] button', 'Log Out');
  await pushers(0, 'no pusher after the log-out');
  console.log('ok: a log-out takes the pusher along');
};

let failed = false;
try {
  await run();
} catch (error) {
  failed = true;
  console.error(scrub(String(error?.stack ?? error)));
  await shot('failed').catch(() => undefined);
} finally {
  await it.end().catch(() => undefined);
}
if (failed) process.exit(1);
console.log('ios-push: ok');
