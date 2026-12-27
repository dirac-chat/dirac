// Calls in the iOS app, between an iPad and an iPhone, over a homeserver that
// has a call server. A ring in a direct chat is answered with the app open,
// each hears the other, mutes, shows the camera; the app is left for a moment
// and for so long that iOS suspends it, and the call is there on return; it
// ends on both once one leaves.
//
// The simulator has no microphone or camera of its own: WebKit gives the page
// invented ones, a tone and a drawn picture, so nothing of the Mac is heard or
// seen. Two things it does not show as a device does. It ends the microphone
// as soon as the app is off the screen, because WebKit's process there may not
// put up iOS's mark for a microphone in use; so only the return is looked at
// here. And it plays through the Mac, whose speakers do not run with the lid
// closed: a sound then ends WebKit's process for media after some seconds and
// the microphone is refused. The suite asks again, as a user would, with the
// microphone's button, and leaves the app only after a while, because WebKit
// ends the page too where that process ends several times in a row. With the
// lid open none of this is needed.
//
// The rest is as for `ios.app.mjs`, with an iPad and an iPhone.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowCalls, device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: ipad, IOS_TEST_IPHONE: iphone, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 2 || !ipad || !iphone || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD, IOS_TEST_IPHONE and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const bundleId = process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev';
const shots = process.env.IOS_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 60_000 };
const FRAME = 'iframe[title="Call Embed"]';
const CALL_MEMBER = 'org.matrix.msc3401.call.member';
/** iOS's word for an app it has suspended (`queryAppState`). */
const SUSPENDED = 2;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the page: keeps the connections of every call's frame, from the frame's
// first moment, so that what goes through them can be counted.
const KEEP_CONNECTIONS = `
  if (window.__calls) return true;
  window.__calls = [];
  setInterval(() => {
    const inside = document.querySelector('${FRAME}')?.contentWindow;
    if (!inside?.RTCPeerConnection || inside.__kept) return;
    inside.__kept = true;
    const Own = inside.RTCPeerConnection;
    inside.RTCPeerConnection = class extends Own {
      constructor(...args) { super(...args); window.__calls.push(this); }
    };
  }, 1);
  return true;`;

// In the page: what goes through the call now. How loud its own microphone
// and the others are, and the pictures that move.
const LOOK = `
  const done = arguments[arguments.length - 1];
  (async () => {
    const seen = { sent: 0, own: 0, got: 0, others: 0, pictures: [] };
    for (const one of window.__calls.filter((c) => c.connectionState === 'connected')) {
      (await one.getStats()).forEach((r) => {
        if (r.kind !== 'audio') return;
        if (r.type === 'media-source') seen.own = Math.max(seen.own, r.audioLevel ?? 0);
        if (r.type === 'outbound-rtp') seen.sent += r.packetsSent ?? 0;
        if (r.type === 'inbound-rtp') {
          seen.got += r.packetsReceived ?? 0;
          seen.others = Math.max(seen.others, r.audioLevel ?? 0);
        }
      });
    }
    const inside = document.querySelector('${FRAME}')?.contentDocument;
    seen.pictures = [...(inside?.querySelectorAll('video') ?? [])]
      .filter((v) => v.videoWidth > 0 && !v.paused && v.srcObject?.getVideoTracks()
        .some((t) => t.readyState === 'live'))
      .map((v) => v.videoWidth);
    return seen;
  })().then(done, (error) => done({ error: String(error) }));`;

const start = (udid, port) =>
  iosApp({
    url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
    udid,
    app,
    bundleId,
    port,
    derivedData: process.env.IOS_TEST_DERIVED_DATA,
  });

const signIn = async (it, account) => {
  await it.toPage();
  await it.waitFor('input[name="usernameInput"]', 'the first login page');
  await it.js('window.location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
  await eventually(
    () =>
      it.js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           [...document.querySelectorAll('input')].some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for homeserver"]');`,
        homeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await it.type('input[name="usernameInput"]', account.user);
  await it.type('input[name="passwordInput"]', account.password);
  await it.click('button[type="submit"]');
  await it.js(KEEP_CONNECTIONS);
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const chat = await me.createRoom({
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [friend.userId],
  });
  await allowCalls(me, chat);
  await friend.join(chat);
  for (const [one, other] of [
    [me, friend],
    [friend, me],
  ]) {
    await one.put(`/user/${encodeURIComponent(one.userId)}/account_data/m.direct`, {
      [other.userId]: [chat],
    });
  }
  await friend.send(chat, 'Are you there?');
  const inCall = async () =>
    (await me.get(`/rooms/${encodeURIComponent(chat)}/state`)).filter(
      (event) => event.type === CALL_MEMBER && Object.keys(event.content ?? {}).length > 0
    ).length;
  const nowInCall = (count, what) =>
    eventually(async () => (await inCall()) === count, { ...PATIENCE, what });

  const devices = [];
  let refused = false;
  const failures = [];
  const check = (ok, what, seen) => {
    console.log(`${ok ? 'ok ' : 'NOT'} ${what}${ok ? '' : ` ${scrub(JSON.stringify(seen))}`}`);
    if (!ok) failures.push(what);
  };
  const look = (it) => it.session.command('POST', '/execute/async', { script: LOOK, args: [] });
  /** Waits until what goes through the call is as `like` says, and tells it if it never is. */
  const comes = async (it, what, like, patience = 20_000) => {
    const end = Date.now() + patience;
    let seen;
    do {
      seen = await look(it);
      if (like(seen)) break;
      await sleep(500);
    } while (Date.now() < end);
    check(like(seen), what, seen);
    return seen;
  };
  const labels = (it) =>
    it.js(`return [...document.querySelectorAll('button')]
      .filter((b) => b.getBoundingClientRect().width > 0)
      .map((b) => b.getAttribute('aria-label') ?? b.innerText.trim())`);
  const button = (it, name) => it.click(`button[aria-label="${name}"]`);
  // Where the bar is narrow the button shows its picture alone.
  const hangUp = (it) =>
    eventually(
      () =>
        it.js(`const end = [...document.querySelectorAll('button')].find((b) =>
          b.getBoundingClientRect().width > 0 &&
          (b.getAttribute('aria-label') ?? b.innerText.trim()) === 'End');
        end?.click();
        return !!end;`),
      { ...PATIENCE, what: 'the button that ends the call' }
    );
  const shot = async (name) => {
    if (!shots) return;
    for (const [at, it] of devices.entries())
      writeFileSync(join(shots, `${name}-${at ? 'iphone' : 'ipad'}.png`), await it.screenshot());
  };
  /**
   * The microphone is sent; once more with its button where the simulator refused it, which then
   * shows as off.
   */
  const speaks = async (it, who) => {
    const end = Date.now() + 14_000;
    while (Date.now() < end) {
      if ((await look(it)).own > 0) return;
      await sleep(1_000);
    }
    refused = true;
    console.log(`    (${who}: the simulator refused the microphone once)`);
    if ((await labels(it)).includes('Mute Microphone')) {
      await button(it, 'Mute Microphone');
      await sleep(800);
    }
    await button(it, 'Unmute Microphone');
  };

  try {
    const port = Number(process.env.IOS_TEST_PORT ?? 8101);
    // One after the other: the driver may first have to build its own app.
    devices.push(await start(ipad, port));
    devices.push(await start(iphone, port + 1));
    const [pad, phone] = devices;
    await Promise.all(devices.map((it, at) => signIn(it, accounts[at])));
    await Promise.all(devices.map((it) => it.waitFor(`[data-room-id="${chat}"]`)));
    await pad.js('window.location.hash = arguments[0]', `#/direct/${encodeURIComponent(chat)}/`);
    await eventually(
      () =>
        pad.js(`return document.querySelector('[data-testid="room-call"]')?.disabled === false`),
      { ...PATIENCE, what: "the call's button in the chat" }
    );
    await pad.click('[data-testid="room-call"]');

    await phone.waitFor('[data-testid="incoming-calls"] [role="alertdialog"]', 'the ring');
    await shot('ring');
    const card = await phone.js(`
      const box = document.querySelector('[data-testid="incoming-calls"] [role="alertdialog"]').getBoundingClientRect();
      const top = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-area-inset-top')) || 0;
      return { left: box.left, right: innerWidth - box.right, top: box.top - top, bottom: innerHeight - box.bottom };`);
    check(
      Object.values(card).every((space) => space >= 0),
      'the ring fits the iPhone',
      card
    );
    await phone.clickText('[data-testid="incoming-calls"] button', 'Voice');
    await nowInCall(2, 'two in the call');
    await eventually(
      () => phone.js(`return !document.querySelector('[data-testid="incoming-calls"]')`),
      { ...PATIENCE, what: 'the ring gone' }
    );
    await Promise.all([speaks(pad, 'iPad'), speaks(phone, 'iPhone')]);
    await comes(phone, 'the iPhone hears the iPad', (seen) => seen.others > 0);
    await comes(pad, 'the iPad hears the iPhone', (seen) => seen.others > 0);
    await shot('call');
    const offered = (await Promise.all(devices.map(labels))).flat();
    check(
      offered.includes('Turn On Camera') && !offered.includes('Share Screen'),
      'the camera is offered, the screen is not',
      offered
    );

    await button(pad, 'Mute Microphone');
    await comes(phone, 'muted, the iPad is silent on the iPhone', (seen) => seen.others === 0);
    await button(pad, 'Unmute Microphone');
    await comes(phone, 'and is heard again', (seen) => seen.others > 0);

    await button(pad, 'Turn On Camera');
    await comes(phone, "the iPhone shows the iPad's picture", (seen) => seen.pictures.length > 0);
    await sleep(2_000);
    await shot('camera');

    if (refused) await sleep(45_000);
    // For a moment, and until iOS suspends the app.
    for (const { away, long } of [
      { away: 'for a moment', long: false },
      { away: 'until it is suspended', long: true },
    ]) {
      let state;
      await phone.leaveFor(async () => {
        const end = Date.now() + (long ? 90_000 : 6_000);
        do {
          await sleep(3_000);
          state = await phone.native('queryAppState', { bundleId });
        } while (Date.now() < end && !(long && state === SUSPENDED));
        await sleep(long ? 20_000 : 0);
      });
      if (long && state !== SUSPENDED)
        console.log('    (iOS did not suspend the app: it went on in the background)');
      check((await inCall()) === 2, `left ${away}, both are in the call`, await inCall());
      await comes(phone, 'the iPhone hears the iPad on its return', (seen) => seen.others > 0);
      await comes(pad, 'and the iPad the iPhone', (seen) => seen.others > 0);
    }
    await button(pad, 'Open Chat');
    await friend.send(chat, 'Good to hear you');
    await eventually(() => pad.js(`return document.body.innerText.includes('Good to hear you')`), {
      ...PATIENCE,
      what: 'a message beside the call',
    }).catch(() => check(false, 'a message sent during the call shows in the chat'));

    await hangUp(phone);
    // With two in a direct chat, the call is over once one of them leaves.
    await nowInCall(0, 'nobody in the call');
    await eventually(
      async () => (await pad.js(`return document.querySelectorAll('${FRAME}').length`)) === 0,
      { ...PATIENCE, what: 'the call gone from the iPad' }
    );
    const left = await Promise.all(
      devices.map((it) => it.js(`return document.querySelectorAll('${FRAME}').length`))
    );
    check(
      left.every((count) => count === 0),
      'nothing of the call is left on either',
      left
    );
    await shot('over');
  } catch (error) {
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    await Promise.all(devices.map((it) => it.end().catch(() => undefined)));
  }
  assert.deepEqual(failures, []);
  console.log('the iOS calls work');
};

run().then(
  () => process.exit(0),
  (error) => {
    console.error(scrub(String(error?.stack ?? error)));
    process.exit(1);
  }
);
