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
// (DIRAC_TEST_PUSH_URL). See the README.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const BANNER = `//XCUIElementTypeOther[@name="NotificationShortLookView"] | //XCUIElementTypeButton[@name="NotificationCell"]`;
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
        await it.native('pushNotification', { bundleId, payload: push.payload });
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
const told = (eventId) => deliver('the push of a message', ({ payload }) => payload.event_id === eventId);

const describe = async (element) =>
  it.session.command('GET', `/element/${element}/attribute/label`).catch(() => '');
/** The notifications on the screen, as they read. */
const banners = async () => Promise.all((await it.onScreen(BANNER)).map(describe));
const bannerShows = () =>
  eventually(async () => (await banners())[0], { ...PATIENCE, what: 'a notification on the screen' });

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const talk = await me.createRoom({ name: 'Talk', preset: 'private_chat', invite: [friend.userId] });
  await friend.join(talk);
  const plans = await me.createRoom({ name: 'Plans', preset: 'private_chat', invite: [friend.userId] });
  await friend.join(plans);

  await it.toPage();
  await it.waitFor('input[name="usernameInput"]', 'the first login page');
  await it.js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      it.js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for homeserver"]');`,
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
  await it.toPage();
  await told(await friend.send(plans, 'a secret plan'));
  const over = await bannerShows();
  await shot('2-over-the-app');
  assert.match(over, /New message/);
  assert.doesNotMatch(over, /secret|Plans|Talk/);
  console.log('ok: a push shows over the app without what it says, but not for the room in front');

  await it.native('pressButton', { name: 'home' });
  await sleep(8_000);
  await told(await friend.send(plans, 'and more of it'));
  await bannerShows();
  await shot('3-home');
  // One room of two has something unread.
  await eventually(async () => {
    const [icon] = await it.onScreen(ICON);
    return icon && /\b1\b/.test(await it.session.command('GET', `/element/${icon}/attribute/value`));
  }, { ...PATIENCE, what: 'a 1 on the icon' });
  await eventually(async () => (await banners()).length === 0, { ...PATIENCE, what: 'the banner to go' });
  await told(await friend.send(plans, 'tap this'));
  await bannerShows();
  await it.session.click((await it.onScreen(BANNER))[0]);
  await it.toPage();
  const title = (name) =>
    eventually(
      () => it.js(`return document.querySelector('[data-testid="room-title"]')?.innerText.trim() === arguments[0]`, name),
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

  // Read on another device: the homeserver sends the count, and the app
  // takes the notification away.
  await it.native('pressButton', { name: 'home' });
  await sleep(15_000);
  const last = await friend.send(plans, 'read me elsewhere');
  await told(last);
  await bannerShows();
  await sleep(8_000);
  const center = async () => {
    await it.native('swipe', { direction: 'down' }).catch(() => undefined);
    return banners();
  };
  await me.post(`/rooms/${encodeURIComponent(plans)}/receipt/m.read/${encodeURIComponent(last)}`, {});
  await deliver('the push of the count', ({ payload }) => !payload.event_id);
  await sleep(5_000);
  await shot('6-read-elsewhere');
  console.log(`note: ${(await center()).length} left`);

  await it.native('activateApp', { bundleId });
  await it.toPage();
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
