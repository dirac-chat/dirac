// Dirac's own calls in the iOS app, in a simulator, with people in browsers:
// Dirac's present web client (PEER=dirac) or an unmodified Element Web
// (PEER=element). As for Android (`own-call.mjs`), what counts is what each
// side decodes, never what a client says of itself.
//
//   DIRAC_TEST_HOMESERVER   as the simulator and the browsers reach it, with a
//                           media server both can reach
//   DIRAC_TEST_ACCOUNTS     three: the app's, and two for the browsers
//   APPIUM_URL              Appium with its XCUITest driver, on the simulator's Mac
//   IOS_TEST_UDID, IOS_TEST_APP, IOS_TEST_BUNDLE, IOS_TEST_DERIVED_DATA, IOS_TEST_PORT
//   PEER, PEER_URL          who the others are, and where the client is
//   CASES                   join, again (default: both)
//   RUNS                    how often each runs (default 3)
//   PLAIN=1                 in a room that is not encrypted
//   SHOTS                   a folder for pictures of the simulator's screen

import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { device } from '../support/homeserver.mjs';
import { iosApp } from '../support/iosApp.mjs';
import { eventually } from '../support/webdriver.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { SIGNALS } from './signals.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_UDID: udid, SHOTS: shots } = process.env;
if (!homeserver || accounts.length < 3 || !udid) {
  console.error(
    'own-call/ios: DIRAC_TEST_HOMESERVER, three DIRAC_TEST_ACCOUNTS and IOS_TEST_UDID are needed'
  );
  process.exit(1);
}
const cases = (process.env.CASES ?? 'join,again').split(',');
const runs = Number(process.env.RUNS ?? 3);
const PATIENCE = { timeout: 60_000 };
const LIMIT = 8_000;
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the app's page: keeps what the native part says it decoded.
const HEAR = `
  if (window.__decoded) return true;
  const all = (window.__decoded = {});
  const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
  const id = transformCallback(({ message }) => Object.entries(message ?? {}).forEach(([what, at]) => {
    all[what] = [...(all[what] ?? []), ...at];
  }));
  invoke('plugin:own-calls|register_listener', { event: 'signals', handler: '__CHANNEL__:' + id });
  return true;`;

const it = await iosApp({
  url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
  udid,
  bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
  port: Number(process.env.IOS_TEST_PORT ?? 8111),
  app: process.env.IOS_TEST_APP,
  derivedData: process.env.IOS_TEST_DERIVED_DATA,
  env: { DIRAC_CALL_SIGNALS: '1' },
  acceptAlerts: true,
});
const { browser, makePeer } = await peerMaker(chromium);
const results = [];
const note = (name, passed, details) => {
  results.push(passed);
  console.log(`${passed ? 'pass' : 'FAIL'} ${name} ${JSON.stringify(details)}`);
};
const shot = async (name) => {
  if (shots) writeFileSync(`${shots}/${name}.png`, await it.screenshot());
};

/** When `by` first decoded `of` after `from`, or undefined: its sound, and its picture. */
const firstAfter = async (by, of, from) => {
  const decoded = await by.decoded();
  const { tone, color } = SIGNALS[of.name];
  const first = (what) => (decoded[what] ?? []).find((at) => at > from);
  return { sound: first(`tone:${tone}`), picture: first(`picture:${color}`) };
};
/** Waits until each of `sides` decoded every other after `from`: ms by direction. */
const everyoneDecodes = async (sides, from, timeout = 30_000) => {
  const pairs = sides.flatMap((by) => sides.filter((of) => of !== by).map((of) => [by, of]));
  const times = {};
  await eventually(
    async () => {
      for (const [by, of] of pairs) {
        const { sound, picture } = await firstAfter(by, of, from);
        times[`${by.name}<${of.name}`] = {
          sound: sound && sound - from,
          picture: picture && picture - from,
        };
      }
      return Object.values(times).every(({ sound, picture }) => sound && picture);
    },
    { timeout, interval: 300 }
  ).catch(() => {});
  const all = Object.values(times).flatMap(({ sound, picture }) => [sound, picture]);
  return { worst: all.every(Boolean) ? Math.max(...all) : Infinity, times };
};

const signIn = async (account) => {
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
};
/** Presses the button that is called `name`, by its label or its text. */
const press = (name) =>
  eventually(
    () =>
      it.js(
        `const one = [...document.querySelectorAll('button')].find((b) =>
           b.getBoundingClientRect().width > 0 && !b.disabled &&
           (b.getAttribute('aria-label') ?? b.innerText.trim()) === arguments[0]);
         one?.click();
         return !!one;`,
        name
      ),
    { ...PATIENCE, what: `the button ${name}` }
  );

let code = 1;
try {
  const users = await Promise.all(accounts.slice(0, 3).map((each) => device(homeserver, each)));
  const room = await callRoom(users[0], users.slice(1), { plain: !!process.env.PLAIN });
  await signIn(accounts[0]);
  await it.waitFor(`[data-room-id="${room}"]`, 'the room in the list');
  await it.js(HEAR);
  const app = { name: 'phone', decoded: () => it.js('return window.__decoded') };
  await it.js('window.location.hash = arguments[0]', `#/home/${encodeURIComponent(room)}/`);
  await it.waitFor('[data-testid="room-call"]');
  const [first, second] = await Promise.all(
    ['first', 'second'].map((name, at) => makePeer(name, accounts[at + 1], users[at + 1].userId))
  );
  await Promise.all([first.open(room), second.open(room)]);
  await shot('room');

  let camera = false;
  const enter = async () => {
    const from = Date.now();
    await it.click('[data-testid="room-call"]');
    if (!camera) {
      // The app keeps the choice for the next call.
      await press('Turn On Camera');
      camera = true;
    }
    return from;
  };
  const leave = async () => {
    await press('End');
    await eventually(() => it.js(`return !document.querySelector('[data-testid="call-stage"]')`), {
      ...PATIENCE,
      what: 'the call to be gone',
    });
  };

  if (cases.includes('join')) {
    for (let run = 1; run <= runs; run += 1) {
      const from = await enter();
      const at = await first.join();
      const { worst, times } = await everyoneDecodes([app, first], at);
      note(`join ${run}`, worst < LIMIT, { ...times, pressedBefore: at - from });
      await pause(1_500);
      await shot(`join-${run}`);
      await first.leave();
      await leave();
      await pause(2_000);
    }
  }
  if (cases.includes('again')) {
    await first.join();
    for (let run = 1; run <= runs; run += 1) {
      const from = await enter();
      const back = await everyoneDecodes([app, first], from);
      const at = await second.join();
      const three = await everyoneDecodes([app, first, second], at);
      note(`again ${run}`, back.worst < LIMIT && three.worst < LIMIT, {
        back: back.times,
        three: three.times,
      });
      await shot(`again-${run}`);
      await second.leave();
      await leave();
      await pause(2_000);
    }
  }
  code = results.length > 0 && results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.error(error);
  await shot('error').catch(() => {});
} finally {
  await browser.close();
  await it.end().catch(() => {});
}
process.exit(code);
