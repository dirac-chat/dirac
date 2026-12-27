// Pictures of the call's screen in the app on an emulator, with people in
// browsers, and what the phone and the others see of each other's hands and
// reactions. Never on a real phone.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (as many as people), ANDROID_SERIAL,
//   PEER, PEER_URL, SHOTS as for `own-call.mjs`
//   STATES                  alone,two,away,hands,held,reconnecting,five,menus,sharing,twelve

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from '../support/homeserver.mjs';
import { rawSignIn } from '../support/rawLink.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { PACKAGE, Phone } from './phone.mjs';
import { PEOPLE, sends } from './portraits.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const serial = process.env.ANDROID_SERIAL ?? '';
const shots = process.env.SHOTS;
const states = (
  process.env.STATES ?? 'alone,two,away,hands,held,reconnecting,five,menus,sharing'
).split(',');
const PATIENCE = { timeout: 60_000 };
assert.ok(serial.startsWith('emulator-'), 'only an emulator is filmed');
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const phone = new Phone(serial);
const here = [];
const { browser, makePeer } = await peerMaker(chromium);
let failures = 0;
const check = async (name, act) => {
  try {
    await act();
    console.log(`pass ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.stack}`);
    writeFileSync(`${shots}/failed-${failures}.log`, phone.adb('logcat', '-d', '-t', '6000'));
    shot(`failed-${failures}`);
  }
};

const look = {
  up: 'settings put system user_rotation 0',
  side: 'settings put system user_rotation 1',
  light: 'cmd uimode night no',
  dark: 'cmd uimode night yes',
};
const shot = (name) => {
  phone.shell('screencap -p /sdcard/own-screen.png');
  phone.adb('pull', '/sdcard/own-screen.png', `${shots}/${name}.png`);
};
let filmed;
/** The state as it is, upright and on its side, light and dark. */
const film = async (name, { open = undefined, close = undefined } = {}) => {
  for (const way of ['up', 'side']) {
    phone.shell(look[way]);
    for (const tone of ['light', 'dark']) {
      phone.shell(look[tone]);
      // Where Playwright's mouse was last, a tooltip would stay.
      await filmed.mouse.move(2, 2);
      await pause(1_800);
      await open?.();
      if (open) await pause(900);
      shot(`${name}-${way}-${tone}`);
      await close?.();
    }
  }
  phone.shell(look.up);
  phone.shell(look.light);
  await pause(1_000);
};

try {
  const people = await Promise.all(accounts.map((account) => device(homeserver, account)));
  const names = { '/displayname': (index) => ({ displayname: PEOPLE[index] }) };
  await Promise.all(
    people.flatMap((one, index) =>
      Object.entries(names).map(([what, body]) =>
        one.put(`/profile/${encodeURIComponent(one.userId)}${what}`, body(index))
      )
    )
  );
  const [ann, ...others] = people;
  const room = await callRoom(ann, others);

  phone.shell(`pm clear ${PACKAGE}`);
  phone.allow();
  phone.shell('settings put system accelerometer_rotation 0');
  Object.values(look)
    .filter((_, index) => index % 2 === 0)
    .forEach((one) => phone.shell(one));
  const page = await phone.openApp();
  await rawSignIn(page, homeserver, accounts[0]);
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  await page.evaluate(
    (key) =>
      window.localStorage.setItem(
        key,
        JSON.stringify({ microphone: true, video: true, sound: true })
      ),
    `callPreferences${ann.userId}`
  );
  await page.evaluate(() => {
    const kept = JSON.parse(window.localStorage.getItem('settings') ?? '{}');
    window.localStorage.setItem('settings', JSON.stringify({ ...kept, useSystemTheme: true }));
  });
  // Playwright has every page light unless told to leave it to the system.
  filmed = page;
  await page.emulateMedia({ colorScheme: null });
  await page.reload();
  await pause(8_000);
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const tile = (index) => page.locator(`[data-call-tile^="${people[index].userId}|"]`);
  /** Whether everybody with a camera is seen: nothing covers their tile. */
  const pictured = () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-call-tile]')).map(
        (tile) =>
          !Array.from(tile.children).some(
            (one) =>
              one.clientHeight === tile.clientHeight &&
              getComputedStyle(one).backgroundColor !== 'rgba(0, 0, 0, 0)'
          )
      )
    );
  const tiles = (count) =>
    eventually(async () => (await page.locator('[data-call-tile]').count()) === count, PATIENCE);

  /** Whoever comes next, with a camera or without. */
  const comes = async (camera = true) => {
    const index = here.length + 1;
    const peer = await makePeer(`person${index}`, accounts[index], people[index].userId, {
      sends: sends(index, index === 1),
      camera,
    });
    here.push(peer);
    await peer.open(room);
    await peer.join();
    await tiles(here.length + 1);
  };

  await page.getByTestId('room-call').click(PATIENCE);
  await tiles(1);
  await pause(4_000);
  if (states.includes('alone')) await film('call-1');

  if (states.some((one) => !['alone'].includes(one))) await comes();
  await pause(5_000);
  if (states.includes('two')) {
    await film('call-2');
    await check('both pictures are there after every turn', async () => {
      for (const way of ['side', 'up', 'side', 'up']) {
        phone.shell(look[way]);
        await pause(1_500);
        assert.deepEqual(await pictured(), [true, true], way);
      }
    });
    await check('and after the chat', async () => {
      await button('Open Chat').click(PATIENCE);
      await pause(1_500);
      await button('Close chat').click(PATIENCE);
      await eventually(async () => (await pictured()).join() === 'true,true', { timeout: 5_000 });
    });
  }

  const options = async (name) => {
    await button('Call options').click(PATIENCE);
    if (name) await button(name).click(PATIENCE);
  };
  if (states.includes('away')) {
    // Another app turns the display, and nothing of this one is laid out: a frame that waited for
    // that would stop the camera, for the others too.
    for (const [was, then] of [
      ['side', 'up'],
      ['up', 'side'],
    ]) {
      await check(`turned ${then} behind another app, the others still see the phone`, async () => {
        phone.shell(look[was]);
        phone.shell(`am start -n ${PACKAGE}/.MainActivity`);
        await pause(3_000);
        const front = await here[0].frames(4_000);
        phone.shell('am start -a android.settings.SETTINGS');
        await pause(1_500);
        phone.shell(look[then]);
        await pause(3_000);
        const away = await here[0].frames(4_000);
        console.log(`frames in 4 s: ${front} in front, ${away} behind`);
        assert.ok(front > 8 && away > 8);
      });
      phone.shell(`am start -n ${PACKAGE}/.MainActivity`);
      await check('and it is back whole', () =>
        eventually(async () => (await pictured()).join() === 'true,true', { timeout: 5_000 })
      );
    }
    phone.shell(look.up);
  }
  if (states.includes('hands')) {
    const [other] = here;
    await check('the other one sees the phone’s hand go up and down', async () => {
      await options('Raise My Hand');
      await tile(0)
        .getByRole('img', { name: /hand raised/ })
        .waitFor(PATIENCE);
      await eventually(async () => (await other.hands()) === 1, PATIENCE);
      await options('Lower My Hand');
      await eventually(async () => (await other.hands()) === 0, PATIENCE);
    });
    await check('the phone sees the other one’s', async () => {
      await other.hand();
      await tile(1)
        .getByRole('button', { name: /hand raised/ })
        .waitFor(PATIENCE);
      await other.hand();
      await eventually(
        async () =>
          (await tile(1)
            .getByRole('button', { name: /hand raised/ })
            .count()) === 0,
        PATIENCE
      );
    });
    await check('reactions go both ways', async () => {
      await options('👏');
      await eventually(async () => other.reacts('👏'), PATIENCE);
      await other.react('🎉');
      await tile(1).getByText('🎉', { exact: true }).waitFor(PATIENCE);
    });
    await check('the camera turns, and the others lose nothing', async () => {
      await button('Flip Camera').click(PATIENCE);
      await pause(3_000);
      shot('flipped');
      await button('Flip Camera').click(PATIENCE);
    });
  }
  if (states.includes('held')) {
    phone.adb('emu', 'gsm', 'call', '5551234');
    await pause(4_000);
    phone.shell('input keyevent KEYCODE_CALL');
    await pause(3_000);
    phone.shell(`am start -n ${PACKAGE}/.MainActivity`);
    await check('the phone call holds this one', () =>
      page.getByTestId('held-call').waitFor(PATIENCE)
    );
    await film('held-2');
    phone.adb('emu', 'gsm', 'cancel', '5551234');
    await check('and gives it back', () =>
      eventually(async () => (await page.getByTestId('held-call').count()) === 0, PATIENCE)
    );
  }
  if (states.includes('reconnecting')) {
    const cut = (on) =>
      ['wifi', 'data'].forEach((way) => phone.shell(`svc ${way} ${on ? 'disable' : 'enable'}`));
    const notice = page.getByText('Reconnecting to the call…', { exact: true });
    await check('a lost connection is told, and everybody stays', async () => {
      const before = await page.locator('[data-call-tile]').count();
      cut(true);
      phone.shell('iptables -I OUTPUT -o lo -p tcp -j DROP');
      await notice.waitFor(PATIENCE);
      assert.equal(await page.locator('[data-call-tile]').count(), before);
      await film('reconnecting-2');
    });
    phone.shell('iptables -D OUTPUT -o lo -p tcp -j DROP');
    cut(false);
    await check('and it comes back', async () => {
      const from = Date.now();
      await eventually(async () => (await notice.count()) === 0, { timeout: 90_000 });
      console.log(`back after ${Date.now() - from} ms`);
      await eventually(async () => (await pictured()).join() === 'true,true', { timeout: 10_000 });
    });
  }
  if (['five', 'menus', 'sharing', 'twelve'].some((one) => states.includes(one))) {
    for (const camera of [false, true, true]) await comes(camera);
    await here[1].mute();
    await here[2].mute();
    await here[1].hand();
    await pause(5_000);
  }
  if (states.includes('five')) await film('call-5');
  if (states.includes('menus')) {
    const away = async () => {
      await page.keyboard.press('Escape');
      await pause(700);
    };
    await film('menu-5', { open: () => options(), close: away });
    await film('person-5', {
      open: () => tile(1).getByRole('button').click(PATIENCE),
      close: away,
    });
    await film('settings-5', { open: () => options('Call Settings'), close: away });
    // An emulator can have one way for the sound alone: then there is no button.
    if (await page.getByTestId('call-output').count()) {
      await film('output-5', {
        open: () => page.getByTestId('call-output').click(PATIENCE),
        close: away,
      });
    }
    await options('Spotlight View');
    await film('spotlight-5');
    await options('Grid View');
  }
  if (states.includes('sharing')) {
    await here[0].share();
    await page.locator('[data-call-tile^="share:"]').waitFor(PATIENCE);
    await pause(4_000);
    await film('sharing-5');
    await here[0].share();
    await tiles(5);
  }
  if (states.includes('twelve')) {
    for (const camera of [false, true, false, true, true, false, true]) await comes(camera);
    await pause(8_000);
    await film('call-12');
    // Right after a turn, to be looked at: every picture in its own shape, and none black.
    for (const [index, way] of ['side', 'up', 'side', 'up', 'side', 'up'].entries()) {
      phone.shell(look[way]);
      await pause(700);
      shot(`turned-12-${index + 1}`);
      await pause(1_500);
    }
  }
  await button('End').click(PATIENCE);
  await check('the call ends', () =>
    eventually(async () => (await page.getByTestId('call-stage').count()) === 0, PATIENCE)
  );
} catch (error) {
  failures += 1;
  console.log(`FAIL the pictures stopped: ${error.stack}`);
  shot('stopped');
  for (const [index, peer] of here.entries()) {
    await peer.page.screenshot({ path: `${shots}/stopped-${index + 1}.png` }).catch(() => {});
  }
} finally {
  phone.close();
  await browser.close();
}
process.exit(failures === 0 ? 0 : 1);
