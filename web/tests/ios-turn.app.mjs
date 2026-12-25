// Turning the iPad while a page opens. Upright, a large iPad is narrower than a
// computer's window, so turning it changes the app's layout; what was pressed
// just before still opens, in both directions: a room, and a
// room that is being created. Then the message box takes what is typed, and
// what stood in it is still there.
//
// The press comes at the moment the page is told of its new size, before the
// app has drawn its other layout. The rest is as for `ios.app.mjs`, with one
// simulator and an attached keyboard.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: udid, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 1 || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, one of DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const shots = process.env.IOS_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 60_000 };
const COMPOSER = '[data-editable-name="RoomInput"]';
const LAYOUT_WIDTH = 1124;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const harbor = await me.createRoom({ name: 'Harbor', preset: 'private_chat' });
  const quay = await me.createRoom({ name: 'Quay', preset: 'private_chat' });

  const it = await iosApp({
    url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
    udid,
    app,
    bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
    port: Number(process.env.IOS_TEST_PORT ?? 8101),
    derivedData: process.env.IOS_TEST_DERIVED_DATA,
    hardwareKeyboard: true,
  });
  const shot = async (name) => {
    if (shots) writeFileSync(join(shots, `${name}.png`), await it.screenshot());
  };
  const failures = [];
  const check = (ok, what, seen) => {
    console.log(`${ok ? 'ok ' : 'NOT'} ${what}${ok ? '' : ` ${JSON.stringify(seen)}`}`);
    if (!ok) failures.push(what);
  };

  const state = () =>
    it.js(
      `return {
         address: decodeURIComponent(location.hash),
         wide: window.innerWidth > ${LAYOUT_WIDTH},
         box: document.querySelector('${COMPOSER}')?.innerText.replace(/\\uFEFF/g, '').trim().toLowerCase(),
         boxes: document.querySelectorAll('${COMPOSER}').length,
       };`
    );
  /** Turns the device, and presses `css` as the page is told of it. */
  const turnAndPress = async (orientation, css) => {
    await it.js(
      `window.__pressed = undefined;
       window.addEventListener('resize', () => {
         const target = document.querySelector(arguments[0]);
         window.__pressed = !!target;
         target?.click();
       }, { once: true, capture: true });`.replace('arguments[0]', JSON.stringify(css))
    );
    await it.turn(orientation);
    assert.equal(await it.js('return window.__pressed'), true, `${css} was there to press`);
  };
  /** Whether the address comes to name `part` and stays there. */
  const opens = async (part, what) => {
    const there = await eventually(async () => (await state()).address.includes(part), {
      timeout: 15_000,
      what,
    }).then(
      () => true,
      () => false
    );
    await sleep(1_500);
    const seen = await state();
    check(there && seen.address.includes(part), what, seen);
    return seen;
  };

  try {
    await it.toPage();
    await it.turn('LANDSCAPE');
    await it.waitFor('input, button', 'the first login page');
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
    await it.waitFor(`[data-room-id="${harbor}"]`, 'the room list');
    // The question of a new sign-in is answered by now (`iosApp`).
    await sleep(14_000);

    const ways = [
      { orientation: 'PORTRAIT', name: 'upright', wide: false },
      { orientation: 'LANDSCAPE', name: 'on its side', wide: true },
    ];
    for (const { orientation, name, wide } of ways) {
      const [from, to] = wide ? [quay, harbor] : [harbor, quay];
      await it.clickText(`[data-room-id="${from}"] *`, from === harbor ? 'Harbor' : 'Quay');
      await it.waitFor(COMPOSER, 'the message box');
      await turnAndPress(orientation, `[data-room-id="${to}"] a`);
      const seen = await opens(to, `a room pressed as the iPad is turned ${name} opens`);
      check(seen.wide === wide, `${name} the page has the other layout`, seen);
      check(seen.boxes === 1, `${name} there is one message box`, seen);
      await it.click(COMPOSER);
      await it.keys(`written ${name}`);
      await eventually(async () => (await state()).box === `written ${name}`, {
        timeout: 5_000,
        what: 'the words in the box',
      }).catch(() => undefined);
      check(
        (await state()).box === `written ${name}`,
        `${name} the box takes words`,
        await state()
      );
      await shot(`room-${name.replace(/ /g, '-')}`);

      // Turned there and back, what was written is still there.
      await it.turn(wide ? 'PORTRAIT' : 'LANDSCAPE');
      await sleep(1_500);
      await it.turn(orientation);
      await sleep(1_500);
      const kept = await state();
      check(
        kept.box === `written ${name}` && kept.address.includes(to),
        `${name} the words are kept through a turn there and back`,
        kept
      );

      const made = wide ? 'Paper Boats' : 'Paper Kites';
      await it.click('[aria-label="Add a room"]');
      await it.clickText('button *, [role="menuitem"] *', 'Create Room');
      await it.waitFor('form[data-create] [data-create-name]', 'the form of a new room');
      await it.type('form[data-create] [data-create-name]', made);
      await turnAndPress(
        wide ? 'PORTRAIT' : 'LANDSCAPE',
        'form[data-create] button[type="submit"]'
      );
      // It is joined a moment before it has its name.
      const { created } = await eventually(
        async () => {
          const { joined_rooms: joined } = await me.get('/joined_rooms');
          const names = await Promise.all(
            joined.map((id) =>
              me.get(`/rooms/${encodeURIComponent(id)}/state/m.room.name`).catch(() => undefined)
            )
          );
          const at = names.findIndex((one) => one?.name === made);
          return at >= 0 && { created: joined[at] };
        },
        { ...PATIENCE, what: 'the new room' }
      );
      await opens(created, `a room created as the iPad is turned, from ${name}, opens`);
      check(
        !(await it.js('return !!document.querySelector("form[data-create]")')),
        'and its form is gone'
      );
      await shot(`created-${name.replace(/ /g, '-')}`);
      await it.turn(orientation);
      await sleep(1_000);
    }
  } catch (error) {
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    await it.end().catch(() => undefined);
  }
  assert.deepEqual(failures, []);
};

try {
  await run();
} catch (error) {
  console.error(scrub(String(error?.stack ?? error)));
  process.exit(1);
}
console.log('ios-turn: ok');
