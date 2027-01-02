// Drives the iOS app, with the backend running natively in it, on an iPad
// simulator (and an iPhone's beside it) against a real homeserver: the page
// from Tauri's own origin and never as the desktop app, login, the room list,
// a message received and sent, an encrypted message read by the other device's
// app and its answer, the session kept over a restart, a new sign-in verified
// with the recovery key, the app left for a while and opened again, and turned.
// Without an iPhone (IOS_TEST_IPHONE) the other account writes by itself, and
// the encrypted answer is left out: for a Mac too small for two simulators.
// IOS_TEST_IPAD may then be an iPhone too, with IOS_TEST_KIND=iPhone: there a
// room covers the list.
//
// It needs Appium with its XCUITest driver on a Mac, a debug build of the app
// for the simulator, a hardware keyboard connected to the iPad's simulator, and
// the homeserver reachable from that Mac at the address the suite is given. The
// accounts have no other sign-in and no recovery key. See the README.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: ipad, IOS_TEST_IPHONE: iphone, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 2 || !ipad || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const url = process.env.APPIUM_URL ?? 'http://127.0.0.1:4723';
const bundleId = process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev';
const derivedData = process.env.IOS_TEST_DERIVED_DATA;
const shots = process.env.IOS_TEST_SCREENSHOTS;
const kind = process.env.IOS_TEST_KIND ?? 'iPad';
if (shots) mkdirSync(shots, { recursive: true });
// Failure output names no homeserver, account, room or token.
const { scrub } = scrubber(homeserver);

const PATIENCE = { timeout: 90_000 };
const COMPOSER = '[data-editable-name="RoomInput"]';
// Keys by their number among those of a keyboard (USB HID).
const KEY_1 = 0x1e;
const KEY_ENTER = 0x28;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const opened = [];
const start = async (udid, port) => {
  const it = await iosApp({ url, udid, bundleId, port, app, derivedData });
  opened.push(it);
  await it.toPage();
  return it;
};
const shot = async (it, name) => {
  if (shots) writeFileSync(join(shots, `${name}.png`), await it.screenshot());
};

const signIn = async (it, account) => {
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
  await it.type('input[name="usernameInput"]', account.user);
  await it.type('input[name="passwordInput"]', account.password);
  await it.click('button[type="submit"]');
};
// In the page: whether an element is there and nothing covers its middle.
const SHOWN = `const shown = (one) => {
  const box = one?.getBoundingClientRect();
  return !!box && one.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
};`;
/** On an iPhone a room covers the list: back to it, where it does. */
const toList = (it) =>
  eventually(
    () =>
      it.js(
        `${SHOWN}
         const all = (css) => Array.from(document.querySelectorAll(css));
         if (all('[data-room-id]').some(shown)) return true;
         all('button[aria-label="Back"]').find(shown)?.click();
         return false;`
      ),
    { ...PATIENCE, interval: 1_000, what: 'the room list' }
  );
const openRoom = async (it, roomId, name) => {
  await it.waitFor(`[data-room-id="${roomId}"]`, `${name} in the room list`);
  await toList(it);
  await it.clickText(`[data-room-id="${roomId}"] *`, name);
  await it.waitFor('[data-testid="room-title"]');
};
const say = async (it, text) => {
  // It opens a moment after the first encrypted room, and takes the keys.
  await sleep(1_500);
  await eventually(
    () => it.js(`return !document.body.innerText.includes('Show link previews here?')`),
    { ...PATIENCE, what: 'the question about link previews to be gone' }
  );
  await it.click(COMPOSER);
  // The simulator drops a key pressed while its keyboard still comes up.
  await sleep(1_500);
  await it.keys(text);
  // Enter makes a new line where the screen is touched: the button sends.
  const sent = await it.js(
    `const send = document.querySelector('button[aria-label="Send"], button[aria-label="Send message"]');
     if (send) send.click();
     return !!send;`
  );
  if (!sent) await it.press(KEY_ENTER);
};
const written = (it) =>
  it.js(
    `return document.querySelector(arguments[0])?.innerText.replace(/\\uFEFF/g, '').trim().toLowerCase()`,
    COMPOSER
  );
const shows = (it, text) =>
  eventually(
    () =>
      it.js(
        `return Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
           .some((row) => row.innerText.toLowerCase().includes(arguments[0]))`,
        text
      ),
    { ...PATIENCE, what: `"${text}" in the timeline` }
  );

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat' });
  await friend.join(talk);
  await friend.send(talk, 'did the build finish?');
  const vault = await me.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    invite: [friend.userId],
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await friend.join(vault);

  let pad = await start(ipad, 8101);
  // The webview is there before its page.
  const page = await eventually(
    async () => {
      const is = await pad.js(
        `return { href: location.href, secure: isSecureContext, agent: navigator.userAgent }`
      );
      return is.href === 'about:blank' ? undefined : is;
    },
    { ...PATIENCE, what: 'the page' }
  );
  assert.ok(page.href.startsWith('tauri://localhost'), `loaded from ${page.href}`);
  assert.ok(page.secure, 'not a secure context');
  assert.ok(page.agent.includes(kind), `the ${kind} calls itself something else`);
  await pad.waitFor('input[name="usernameInput"]', 'the first login page');
  await shot(pad, 'ipad-1-login');
  await signIn(pad, accounts[0]);
  await openRoom(pad, talk, 'Talk');
  await shows(pad, 'did the build finish?');
  await say(pad, 'it finished a minute ago');
  await eventually(
    async () =>
      (
        await friend.latest(talk, 5)
      ).some((e) => e.content?.body?.toLowerCase() === 'it finished a minute ago'),
    { ...PATIENCE, what: 'the message at the other account' }
  );
  await shot(pad, 'ipad-2-room');
  console.log('ok: the iPad signs in, shows the room list, receives and sends');

  // An attached keyboard types into the composer with nothing focused, and
  // the page stays where it is meanwhile.
  await pad.js('document.activeElement?.blur()');
  await pad.press(KEY_1, KEY_1 + 1, KEY_1 + 2);
  await sleep(1_500);
  const typed = await pad.js(
    `return [document.querySelector(arguments[0]).innerText.replace(/\\uFEFF/g, '').trim(), scrollY]`,
    COMPOSER
  );
  assert.deepEqual(typed, ['123', 0]);
  await pad.press(KEY_ENTER);
  await shows(pad, '123');
  await pad.js('document.activeElement?.blur()');
  await sleep(1_500);
  // A message held opens its menu, and letting go picks nothing from it.
  const [x, y] = await pad.js(
    `const row = Array.from(document.querySelectorAll('[data-testid="timeline"] [data-item-id]'))
       .find((item) => item.innerText.includes('did the build finish?'));
     const box = row.getBoundingClientRect();
     return [box.x + 120, box.y + box.height - 12];`
  );
  await pad.hold(x, y);
  await sleep(1_500);
  assert.ok(
    await pad.js(
      `return Array.from(document.querySelectorAll('button')).some((b) => b.innerText.trim() === 'Copy Text')`
    ),
    'the menu of a held message is not open'
  );
  await pad.restart();
  await pad.waitFor('[data-room-id]', 'the room list after a restart');
  console.log('ok: an attached keyboard and a held finger do what they should');

  const phone = iphone && (await start(iphone, 8102));
  if (phone) {
    await phone.waitFor('input[name="usernameInput"]', 'the first login page');
    await shot(phone, 'iphone-1-login');
    await signIn(phone, accounts[1]);
    await openRoom(phone, vault, 'Vault');
  }
  await openRoom(pad, vault, 'Vault');
  await say(pad, 'the key is under the mat');
  if (phone) {
    await shows(phone, 'the key is under the mat');
    await say(phone, 'found it thanks');
  } else {
    await say(pad, 'found it thanks');
  }
  await shows(pad, 'found it thanks');
  const sealed = async () =>
    (await me.latest(vault, 20)).filter((event) => event.state_key === undefined);
  await eventually(async () => (await sealed()).length >= 2, {
    ...PATIENCE,
    what: 'both messages at the homeserver',
  });
  assert.ok(
    (await sealed()).every((event) => event.type === 'm.room.encrypted'),
    'a message left in the clear'
  );
  await shot(pad, 'ipad-3-encrypted');
  if (phone) await shot(phone, 'iphone-2-encrypted');
  console.log(
    phone
      ? 'ok: encrypted messages go from the iPad to the iPhone and back'
      : 'ok: messages leave the iPad encrypted (no iPhone: read by itself alone)'
  );

  await pad.restart();
  await pad.waitFor(`[data-room-id="${vault}"]`, 'the room list after a restart');
  await openRoom(pad, vault, 'Vault');
  await shows(pad, 'found it thanks');
  assert.equal(
    await pad.js(`return !!document.querySelector('input[name="passwordInput"]')`),
    false
  );
  console.log('ok: a restart keeps the session and its keys');

  await toList(pad);
  // Recovery is set up on the iPad; the app, installed there afresh, is a
  // further device, verified with the key, and reads what was written before.
  await pad.click('[data-testid="recovery-tab"][data-need="setup"]');
  // The driver is faster than the dialog opens: pressed until it goes on.
  await eventually(
    async () => {
      if (await pad.js(`return !!document.querySelector('[data-testid="recovery-key"]')`))
        return true;
      await pad.js(
        `Array.from(document.querySelectorAll('[data-testid="recovery-dialog"] button'))
           .find((button) => button.innerText.trim() === 'Continue')?.click()`
      );
      return undefined;
    },
    { ...PATIENCE, interval: 1_000, what: 'the recovery key' }
  );
  await pad.clickText('[data-testid="recovery-dialog"] *', 'Show');
  const recoveryKey = await eventually(
    () =>
      pad.js(
        `const key = document.querySelector('[data-testid="recovery-key"]')?.innerText.trim();
         return /^[A-Za-z0-9]{4}( [A-Za-z0-9]{4})+$/.test(key ?? '') ? key : null`
      ),
    { ...PATIENCE, what: 'the recovery key shown' }
  );
  await pad.clickText('[data-testid="recovery-dialog"] button', 'I Have Saved It');
  await eventually(
    async () => (await me.get('/room_keys/version').catch(() => undefined))?.count > 0,
    { ...PATIENCE, what: "the room's key in the backup" }
  );
  await pad.end();
  pad = await start(ipad, 8101);
  await pad.js('window.__verifies = true');
  await signIn(pad, accounts[0]);
  await pad.waitFor('input[name="keyInput"]', 'the question to verify');
  await pad.type('input[name="keyInput"]', recoveryKey);
  await pad.clickText('button', 'Verify');
  await pad.waitFor('[data-testid="recovery-dialog"][data-phase="done"]', 'the device verified');
  await shot(pad, 'ipad-4-verified');
  await pad.clickText('[data-testid="recovery-dialog"] button', 'Done');
  await openRoom(pad, vault, 'Vault');
  await shows(pad, 'the key is under the mat');
  console.log('ok: a new sign-in is verified with the recovery key and reads the old messages');

  if (!phone) await openRoom(pad, talk, 'Talk');
  await pad.js('window.__leftAs = 1');
  await pad.leaveFor(async () => {
    if (phone) await say(phone, 'are you still there');
    else await friend.send(talk, 'are you still there');
    await sleep(40_000);
  });
  await shows(pad, 'are you still there');
  assert.equal(await pad.js('return window.__leftAs ?? null'), 1, 'the page was loaded again');
  await say(pad, 'back again');
  if (phone) await shows(phone, 'back again');
  else {
    await eventually(
      async () =>
        (await friend.latest(talk, 5)).some((e) => e.content?.body?.toLowerCase() === 'back again'),
      { ...PATIENCE, what: 'the answer at the other account' }
    );
  }
  await shot(pad, 'ipad-5-back');
  console.log('ok: left for 40 s and opened again, the page is as it was and catches up');

  // A large iPhone on its side is wide enough for the list beside the room.
  await pad.click(COMPOSER);
  await sleep(1_500);
  await pad.keys('not sent yet');
  const turned = async (way, name) => {
    await pad.turn(way);
    await sleep(2_000);
    await shot(pad, name);
    assert.equal(await written(pad), 'not sent yet', `turned (${way}), the words are kept`);
    await shows(pad, 'back again');
    assert.ok(
      await pad.js(`${SHOWN} return shown(document.querySelector(arguments[0]))`, COMPOSER),
      `turned (${way}), something covers the room`
    );
  };
  await turned('LANDSCAPE', 'ipad-6-sideways');
  await turned('PORTRAIT', 'ipad-7-upright');
  console.log('ok: turned on its side and back, the room is there and the words in its box');
};

let failed = false;
try {
  await run();
} catch (error) {
  failed = true;
  console.error(scrub(String(error?.stack ?? error)));
  await Promise.all(opened.map((it, i) => shot(it, `failed-${i}`).catch(() => undefined)));
} finally {
  await Promise.all(opened.map((it) => it.end().catch(() => undefined)));
}
if (failed) process.exit(1);
console.log('ios: ok');
