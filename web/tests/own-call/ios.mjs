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
//   SLOW                    how many times longer all may take (default 1), on a machine where the
//                           test shows that calls work and not how fast
//   HEADLESS=1              leaves a simulator without a window as it is
//   PEER, PEER_URL          who the others are, and where the client is
//   CASES                   join, again, screen, devices, hold, away, freeze, restart (default: all these);
//                           outside, only on the simulator's own Mac: what the system's call screen asks for
//                           while the app is off the screen;
//                           renewal, alone and only on the simulator's own Mac: the session is renewed while
//                           the app is off the screen and a phone call holds the call. With UNHELD=1
//                           the app holds no time for it, to show what that time is for;
//                           late, whether a call goes on that the system ends, and only much later says it
//                           does not take;
//                           above, only on the simulator's own Mac: a call above its chat, on an iPad with
//                           large letters and the keyboard up, held as for a phone call;
//                           typing, as `above`: the picture of somebody who sends nothing just then stays
//                           as the keyboard comes up. With LETS_GO=1 the page lets it go as it once did,
//                           which has to be seen;
//                           returns, as `above`: whoever drops out of the call and comes back while their
//                           media connection stays is shown with their picture again, only with PEER=element;
//                           arrives, which needs BAD_MEDIA=1: a way out that stands later than the way in, of
//                           which the app's page has to tell, and nothing where there is no wait;
//                           unanswered, which needs BAD_MEDIA=1: what the app publishes is never answered, for one
//                           connection or for all: it takes another, three times in a row, and then keeps the last for two minutes;
//                           look, whether every button is free and clear of the system's edges, both ways round;
//                           secret, which needs OBSERVER and LIVEKIT, and torn and pressed (what is pressed
//                           while the line is torn), which need LINE_PORTS
//   LINE_PORTS              where the app is sent for its media server, and where that is: between them the
//                           case `torn` has a slow line that is torn while the call is being set up
//   FREEZE_FILE             while this file is there, whoever runs this has the media server stand
//                           still; where it says `restart`, that server starts anew and the file goes
//   FREEZE_SECONDS          for how long, in the case `freeze` (default 40)
//   RUNS                    how often each runs (default 3)
//   PLAIN=1                 in a room that is not encrypted
//   BAD_MEDIA=1             for `secret`: whoever runs this put a media server before the app that means harm
//                           (scripts/bad-media-server.mjs); what it does is said in FREEZE_FILE.
//                           BAD_MEDIA=plain: it calls the app's tracks unencrypted, too;
//                           BAD_MEDIA=disguised: and its microphone a screen
//   UNENCRYPTED=1           for `secret`: the app sends without encryption, which must be heard. That shows
//                           that the listener hears, not what keeps it from hearing otherwise
//   OBSERVER                LiveKit's client for browsers (livekit-client.umd.js), for the case `secret`
//   LIVEKIT                 the media server's address, key and secret, separated by commas
//   MEDIA_LOG               the media server's log, for why somebody was let go
//   SOUND_LOG               when each packet of sound came to the media server and left it, for the case
//                           `outside` (`soundPackets.mjs`); of pictures, for the case `returns`
//   SHOTS                   a folder for pictures of the simulator's screen

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { device } from '../support/homeserver.mjs';
import { CALL_LAYOUT, layoutFaults } from '../support/callLayout.mjs';
import { iosApp } from '../support/iosApp.mjs';
import { keyWay, openedAfter } from '../support/keyLog.mjs';
import { offTimes, offsIn, tooLate, wordsIn } from '../support/offLog.mjs';
import { closings } from '../support/mediaLog.mjs';
import { leastLate, playedLate, playsInTime } from '../support/playedLate.mjs';
import { roomToken } from '../support/mediaToken.mjs';
import { tokenGate } from '../support/tokenGate.mjs';
import { decodePng } from '../support/png.mjs';
import { hasVoice, lastSound, packetsIn } from '../support/soundPackets.mjs';
import { wrongOfConnecting } from '../support/stillConnecting.mjs';
import { unaskedFor } from '../support/unaskedFor.mjs';
import { standStill } from '../support/stillProcesses.mjs';
import { eventually } from '../support/webdriver.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { SIGNALS, testSignals } from './signals.mjs';
import { slowLine } from './slowLine.mjs';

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
// A simulator can play what it hears through the Mac's speakers.
process.env.SIGNAL_LEVEL ??= '0.004';
const MEMBER = 'org.matrix.msc3401.call.member';
const cases = (process.env.CASES ?? 'join,again,screen,devices,hold,away,freeze,restart').split(
  ','
);
const runs = Number(process.env.RUNS ?? 3);
const SLOW = Number(process.env.SLOW ?? 1);
const PATIENCE = { timeout: 60_000 * SLOW };
/** On a slow machine only that it works, as the browsers there may need several attempts. */
const LIMIT = SLOW === 1 ? 8_000 : 30_000 * SLOW;
/**
 * For how many ms sound and pictures may still go out after a press that turns them off, and after
 * its word reached the app, on however slow a machine.
 */
const AT_MOST = 200;
/** And until the media server has the last of it, with what the encoder and the packet take. */
const AT_SERVER = AT_MOST + 50;
/** How long what was just turned off may still arrive. */
const REST = 1_000 * SLOW;
/** Why LiveKit's server lets somebody go whose connection it has lost. */
const LOST = 'PEER_CONNECTION_DISCONNECTED';
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the app's page: keeps what the native part says it decoded.
// And when the page gave out each word to the native part.
const HEAR = `
  if (window.__decoded) return true;
  const { fetch } = window;
  window.__sent = [];
  window.fetch = (to, ...rest) => {
    if (String(to?.url ?? to).endsWith('own-calls%7Cask')) window.__sent.push(Date.now());
    return fetch.call(window, to, ...rest);
  };
  const all = (window.__decoded = {});
  const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
  const id = transformCallback(({ message }) => Object.entries(message ?? {}).forEach(([what, at]) => {
    all[what] = [...(all[what] ?? []), ...at];
  }));
  invoke('plugin:own-calls|register_listener', { event: 'signals', handler: '__CHANNEL__:' + id });
  const state = transformCallback(({ message }) => { if (message?.call) window.__call = message.call; });
  invoke('plugin:own-calls|register_listener', { event: 'state', handler: '__CHANNEL__:' + state });
  return true;`;
/** Asks the native part of the running call something, as the page does when a phone call comes. */
const ask = async (what, on) => {
  const at = await it.js(
    `const at = Date.now();
     window.__TAURI_INTERNALS__.invoke('plugin:own-calls|ask', { call: window.__call, what: arguments[0], on: arguments[1] });
     return at;`,
    what,
    on
  );
  if (what === 'hold' && on) presses.push({ device: 'microphone', at }, { device: 'camera', at });
  return Date.now();
};

const began = Date.now();
const step = (what) => console.log(`${((Date.now() - began) / 1000).toFixed(0)} s: ${what}`);
const it = await iosApp({
  url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
  udid,
  bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
  port: Number(process.env.IOS_TEST_PORT ?? 8111),
  app: process.env.IOS_TEST_APP,
  derivedData: process.env.IOS_TEST_DERIVED_DATA,
  env: {
    DIRAC_CALL_SIGNALS: process.env.UNENCRYPTED ? 'plain' : '1',
    ...(cases.includes('late') ? { DIRAC_CALL_ANSWERS_LATE: '8' } : {}),
    ...(cases.includes('renewal')
      ? { DIRAC_TEST_RENEWALS: process.env.UNHELD ? 'unheld' : 'held' }
      : {}),
  },
  acceptAlerts: true,
  headless: !!process.env.HEADLESS,
});
step('the app is on the simulator');
const { browser, makePeer } = await peerMaker(chromium);
const results = [];
/** Tries that prove nothing, as the browser was lost in them (`inCall`, `pressed`); one in a run. */
let voids = 0;
/** A case that iOS gave no occasion for. */
let unproven = false;
/**
 * When this process itself stood still for over a second, and the slow line with it: that is no fault
 * of the app's.
 */
const halts = [];
const stoodAt = [];
let turned = Date.now();
setInterval(() => {
  const now = Date.now();
  if (now - turned > 1_250) {
    halts.push(`${new Date(turned).toISOString().slice(11, 23)} ${now - turned} ms`);
    stoodAt.push([turned, now]);
  }
  turned = now;
}, 250).unref();
/** When it did between two times. */
const stoodBetween = (from, to) => stoodAt.filter(([start, end]) => start < to && end > from);
/** What was turned off in the page since the last case, and how much of the app's log that knew. */
const presses = [];
let offsTold = 0;
/**
 * Prints how a case went. Whatever it is about, each time a device was turned off in it is told, and
 * one that sent anything too long after that fails it: also in a try that was void.
 */
const note = async (name, passed, details) => {
  const sent = await it.js('return window.__sent ?? [];').catch(() => []);
  const all = offsIn(appLog());
  // An app that started anew begins its log anew.
  const off = offTimes(
    all.slice(all.length < offsTold ? 0 : offsTold),
    presses.splice(0),
    sent,
    wordsIn(appLog())
  );
  offsTold = all.length;
  const late = tooLate(off, AT_MOST);
  const good = passed && late.length === 0;
  results.push(good);
  // With the time, for the app's own log.
  console.log(
    `${good ? 'pass' : 'FAIL'} ${name} ${JSON.stringify({
      ...(late.length > 0 ? { OFF_TOO_LATE: late } : {}),
      ...details,
      ...(off.length > 0 ? { off } : {}),
      ...(halts.length > 0 ? { testStoodStill: halts.splice(0) } : {}),
    })} ${new Date().toISOString()}`
  );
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
/**
 * What of each side the media server has, once it is known who they are.
 *
 * @type {() => Promise<object | undefined>}
 */
let whoSends = async () => undefined;
/** Waits until each of `sides` decoded every other after `from`: ms by direction. */
const everyoneDecodes = async (sides, from, timeout = 30_000 * SLOW) => {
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
  const worst = all.every(Boolean) ? Math.max(...all) : Infinity;
  // Where somebody is not heard: who sends at all, by the media server's own word.
  if (worst === Infinity) {
    sides.forEach((one) => one.stillOpen?.());
    times.sending = await whoSends().catch(() => undefined);
  }
  return { worst, times };
};

/** What of `of` each of `sides` still decodes within `ms` from `after` on. */
const stillDecoded = async (sides, of, after, ms = 4_000) => {
  await pause(Math.max(0, after + ms - Date.now()));
  const all = await Promise.all(sides.map((by) => firstAfter(by, of, after)));
  return { sound: all.some(({ sound }) => sound), picture: all.some(({ picture }) => picture) };
};

/**
 * How long after `press` the last sound and picture of `of` arrived at `by`, for what is off now: with
 * the way there and what `by` takes to decode, and by its own page, which can stand still.
 */
const lastArrived = async (by, of, press) => {
  const decoded = await by.decoded();
  const { tone, color } = SIGNALS[of.name];
  const last = (what) => (decoded[what]?.length ? Math.max(...decoded[what]) - press : undefined);
  return { sound: last(`tone:${tone}`), picture: last(`picture:${color}`) };
};

/** The color in the middle of each tile as the simulator shows it, from the largest tile down. */
const tileColors = async () => {
  const [tiles, width] = await it.js(`return [
    [...document.querySelectorAll('[data-call-tile]')].map((one) => one.getBoundingClientRect())
      .filter(({ width }) => width > 0)
    .map(({ x, y, width, height }) => ({ x, y, width, height })), window.innerWidth]`);
  const { width: wide, channels, data } = decodePng(Buffer.from(await it.screenshot()));
  const scale = wide / width;
  return tiles
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .map((tile) => {
      // Above the middle, where neither a name nor another tile is; the bar that wanders is white.
      const seen = [0.2, 0.35, 0.5, 0.65, 0.8].map((part) => {
        const x = Math.round((tile.x + tile.width * part) * scale);
        const y = Math.round((tile.y + tile.height * 0.3) * scale);
        const [red, green, blue] = data.subarray((y * wide + x) * channels);
        // Also at the soft edge of the bar.
        if (red > 150 && red - green > 30 && red - blue > 30) return 'red';
        if (blue > 150 && blue - red > 30 && blue - green > 30) return 'blue';
        return red > 200 && green > 200 && blue > 200 ? 'white' : `${red},${green},${blue}`;
      });
      return seen.filter((one) => one !== 'white').join(' ') || 'white';
    });
};
const allOf = (color) => (seen) =>
  seen !== undefined && seen.split(' ').every((one) => one === color);

/** Has whoever runs this `restart` the media server, or a harmful one do as it is told: what that came to. */
const toMedia = async (word) => {
  const { FREEZE_FILE: file } = process.env;
  if (!file) throw new Error(`for the media server to ${word} FREEZE_FILE is needed`);
  // There with its word at once.
  writeFileSync(`${file}.new`, word);
  renameSync(`${file}.new`, file);
  await eventually(() => !existsSync(file), { timeout: 30_000, interval: 50 });
  return existsSync(`${file}.said`) ? Number(readFileSync(`${file}.said`, 'utf8')) : undefined;
};

const signIn = async (account, userId, at) => {
  await it.toPage();
  // Whether or not the homeserver it begins with, which is not the test's, can be reached.
  await it.waitFor('input, button', 'the first login page');
  // As the user left it before a call: one with the camera on.
  await it.js(
    'window.localStorage.setItem(arguments[0], arguments[1])',
    `callPreferences${userId}`,
    JSON.stringify({ microphone: true, video: true, sound: true })
  );
  await it.js('window.location.hash = arguments[0]', `#/login/${encodeURIComponent(at)}/`);
  await eventually(
    () =>
      it.js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           [...document.querySelectorAll('input')].some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for homeserver"]');`,
        at
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await it.type('input[name="usernameInput"]', account.user);
  await it.type('input[name="passwordInput"]', account.password);
  // The page can still slide over the keyboard under the first tap.
  for (let time = 0; time < 3; time += 1) {
    await it.click('button[type="submit"]');
    const taken = await eventually(
      () =>
        it.js(`return !document.querySelector('input[name="passwordInput"]')?.closest('form')
          ?.querySelector('button[type="submit"]:enabled');`),
      { timeout: 5_000 * SLOW, interval: 200 }
    ).catch(() => false);
    if (taken) break;
    step(`Sign In was not taken at tap ${time + 1}`);
  }
};
const FOLDER = [
  'simctl',
  'get_app_container',
  udid,
  process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
  'data',
];
const logIn = (folder) => `${folder.trim()}/Library/Caches/dirac.log`;
/**
 * Where the app's log is, asked once: `xcrun` takes up to a minute on a slow Mac, and to wait for it
 * in `appLog` halts all of this process, the slow line to the media server with it.
 */
let logFile = logIn((await promisify(execFile)('xcrun', FOLDER)).stdout);
/** The app's own log, only on the simulator's own Mac. */
const appLog = () => {
  if (!existsSync(logFile)) logFile = logIn(execFileSync('xcrun', FOLDER, { encoding: 'utf8' }));
  return readFileSync(logFile, 'utf8');
};
/**
 * What the app did off the screen where a call ended there: it says that the call goes on, and after
 * its end that it can be suspended, with all the time it needed.
 */
const suspendedInOrder = (log) => {
  const goesOn = log.indexOf('a call goes on off the screen');
  const ready = log.lastIndexOf('the app is ready to be suspended');
  const tooSoon = [
    'iOS gives the app no more time',
    'a session renewal was still under way',
  ].filter((one) => log.includes(one));
  return { goesOn, ready, tooSoon, right: goesOn >= 0 && ready > goesOn && tooSoon.length === 0 };
};
/** When the last sound of the microphone went on for each time it was turned off. */
const lastSounds = () =>
  offsIn(appLog())
    .filter((one) => one.device === 'microphone' && !one.none)
    .map(({ afterWord, at }) => ({ after: afterWord, at }));
/** Sound ran until the word, and stopped then: the app looks after a second. */
const stopped = (after) => after > -1_000 && after < AT_MOST;

/** The way of the app's key to the browser `first` in the call that began at `from` (`keyWay`). */
const keyOf = (from, until) =>
  keyWay({
    app: appLog(),
    browser: readFileSync(`${shots}/browser-first-${process.pid}.log`, 'utf8'),
    from,
    until,
  });

const TURNS_OFF = { 'Mute Microphone': 'microphone', 'Turn Off Camera': 'camera' };
/** Presses the button that is called `name`, by its label or its text. */
const press = async (name) => {
  const at = await eventually(
    () =>
      it.js(
        `const one = [...document.querySelectorAll('button')].find((b) =>
           b.getBoundingClientRect().width > 0 && !b.disabled &&
           (b.getAttribute('aria-label') ?? b.innerText.trim()) === arguments[0]);
         if (!one) return 0;
         window.__pressed = Date.now();
         one.click();
         return window.__pressed;`,
        name
      ),
    { ...PATIENCE, what: `the button ${name}` }
  );
  if (TURNS_OFF[name]) presses.push({ device: TURNS_OFF[name], at });
  return at;
};

/** Asks the native part something as the system's call screen does, the app on the screen or off it. */
const askOutside = (what) => {
  execFileSync('xcrun', [
    ...['simctl', 'spawn', udid],
    ...['notifyutil', '-p', `chat.dirac.test.${what}`],
  ]);
  return Date.now();
};

/** Asks the media server itself, as whoever runs it can. */
const askMedia = async (method, body, video) => {
  const [url, key, secret] = (process.env.LIVEKIT ?? '').split(',');
  const answer = await fetch(`${url.replace(/^ws/, 'http')}/twirp/livekit.RoomService/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${roomToken({ key, secret, identity: 'observer', video })}`,
    },
    body: JSON.stringify(body),
  });
  return answer.json();
};
/** Somebody at the media server, by its own word. */
const participants = async (userId) => {
  const { rooms = [] } = await askMedia('ListRooms', {}, { roomList: true });
  const all = await Promise.all(
    rooms.map(({ name: room }) =>
      askMedia('ListParticipants', { room }, { room, roomAdmin: true }).then(
        ({ participants = [] }) => participants
      )
    )
  );
  return all.flat().filter(({ identity }) => identity.startsWith(userId));
};
/** Its session there, by which a later one is told apart. */
const sessionOf = async (userId) => (await participants(userId))[0]?.sid;
/** What it has of their microphone and camera: whether each is there and not muted. */
const atServer = async (userId) => {
  const tracks = (await participants(userId)).flatMap((one) => one.tracks ?? []);
  const on = (source) => tracks.some((one) => one.source === source && !one.muted);
  return { microphone: on('MICROPHONE'), camera: on('CAMERA') };
};
/** How long after `from` the server had both of somebody's on: ms, or `Infinity`. */
const sendsAgain = async (userId, from, timeout = 30_000 * SLOW) => {
  let after = Infinity;
  await eventually(
    async () => {
      const { microphone, camera } = await atServer(userId);
      if (microphone && camera) after = Date.now() - from;
      return after < Infinity;
    },
    { timeout, interval: 300 }
  ).catch(() => {});
  return after;
};

/**
 * Keeps link previews off once the app asks, which it does whenever it likes and over everything;
 * whether the question is there.
 */
const asksOfPreviews = () =>
  it.js(
    `const there = document.body.innerText.includes('Show link previews here?');
     if (there) [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Keep off')?.click();
     return there;`
  );

let code = 1;
try {
  const users = await Promise.all(accounts.slice(0, 3).map((each) => device(homeserver, each)));
  const room = await callRoom(users[0], users.slice(1), { plain: !!process.env.PLAIN });
  // Between the app and the homeserver: each refresh token is taken once, whether or not the app got
  // the answer.
  const gate = cases.includes('renewal')
    ? await tokenGate(homeserver, { strictRefresh: true })
    : undefined;
  await signIn(accounts[0], users[0].userId, gate?.url ?? homeserver);
  if ((await it.js('return typeof AudioContext')) !== 'undefined') {
    throw new Error("the app's page can make sounds: not run beside anybody");
  }
  await it.waitFor(`[data-room-id="${room}"]`, 'the room in the list');
  step('signed in');
  await it.js(HEAR);
  const app = { name: 'phone', decoded: () => it.js('return window.__decoded') };
  await it.js('window.location.hash = arguments[0]', `#/home/${encodeURIComponent(room)}/`);
  await it.waitFor('[data-testid="room-call"]');
  // One more browser is much for a slow Mac: only where a third person comes.
  const three = ['again', 'freeze', 'restart'].some((name) => cases.includes(name));
  const [first, second] = await Promise.all(
    (three ? ['first', 'second'] : ['first']).map((name, at) =>
      makePeer(name, accounts[at + 1], users[at + 1].userId)
    )
  );
  /** Whom the media server let go since `from`, when and why. */
  const letGo = (from) =>
    (process.env.MEDIA_LOG ? closings(readFileSync(process.env.MEDIA_LOG, 'utf8')) : [])
      .filter(({ at }) => at > from)
      .map(({ at, identity, reason }) => ({
        at,
        who: ['phone', 'first', 'second'][
          users.findIndex(({ userId }) => identity.startsWith(`${userId}:`))
        ],
        reason,
      }))
      // Also somebody nobody here knows.
      .map((one) => ({ ...one, who: one.who ?? 'a stranger' }));
  /** Whose membership of the call was written since `from`, when, and whether they are in it by that. */
  const memberships = async (from) =>
    (await users[1].latest(room, 100))
      .filter(({ type, origin_server_ts: at }) => type === MEMBER && at > from)
      .map(({ sender, content, origin_server_ts: at }) => ({
        at: at - from,
        who: ['phone', 'first', 'second'][users.findIndex(({ userId }) => userId === sender)],
        in: Object.keys(content).length > 0,
      }))
      .reverse();
  whoSends = async () => ({
    phone: await atServer(users[0].userId),
    first: await atServer(users[1].userId),
    browser: await first.outgoing(),
    // By the time of day, as the app's log has it.
    letGo: letGo(Date.now() - 120_000 * SLOW).map(
      ({ at, who, reason }) => `${new Date(at).toISOString().slice(11, 23)} ${who} ${reason}`
    ),
  });
  // A browser on a slow Mac can be in the call and send nothing, whatever its buttons show: it
  // joins again, as somebody would who is not heard, twice at most.
  const sends = async (peer) => (await peer.outgoing()).some((one) => one.sends.length > 0);
  const peers = [first, ...(three ? [second] : [])];
  for (const peer of peers) {
    const joinOnce = peer.join.bind(peer);
    const joinAndSend = async (times) => {
      const at = await joinOnce();
      const heard = await eventually(() => sends(peer), {
        timeout: 12_000 * SLOW,
        interval: 500,
      }).catch(() => false);
      // One that did not get in at all is looked after by whoever waits for it.
      if (heard || times === 0 || (await peer.gaveUp())) return at;
      step(`${peer.name} is in the call and sends nothing: it joins again`);
      await peer.leave();
      await pause(2_000);
      return joinAndSend(times - 1);
    };
    peer.join = () => joinAndSend(2);
  }
  await Promise.all(peers.map((peer) => peer.open(room)));
  step('all are in the room');
  await shot('room');

  const enter = async () => {
    await eventually(async () => !(await asksOfPreviews()), { ...PATIENCE, interval: 300 });
    let from = Date.now();
    await it.click('[data-testid="room-call"]');
    await eventually(
      async () => {
        if (await it.js(`return !!document.querySelector('[data-testid="call-stage"]')`))
          return true;
        if (!(await asksOfPreviews())) return false;
        // The question took the tap.
        await eventually(async () => !(await asksOfPreviews()), { ...PATIENCE, interval: 300 });
        from = Date.now();
        await it.click('[data-testid="room-call"]');
        return false;
      },
      { ...PATIENCE, interval: 300, what: 'the call in the app' }
    );
    return from;
  };
  const leave = async () => {
    await press('End');
    await eventually(() => it.js(`return !document.querySelector('[data-testid="call-stage"]')`), {
      ...PATIENCE,
      what: 'the call to be gone',
    });
  };

  const pair = [app, first];
  /** On a slow machine a browser may say that it could not connect: again, as it asks, twice at most. */
  const orAgain = async (met, times = 2) => {
    if (met.worst < Infinity || SLOW === 1 || times === 0 || !(await first.gaveUp())) return met;
    step('the browser did not get into the call, and tries again');
    return orAgain(await everyoneDecodes(pair, await first.join()), times - 1);
  };

  const out = async () => {
    // One that gave up has nothing to leave.
    if (!(await first.gaveUp())) await first.leave();
    await leave();
    await pause(2_000);
  };

  const logged = (from) =>
    appLog()
      .slice(from)
      .split('\n')
      .map((line) => ({ at: Date.parse(line.slice(0, line.indexOf(' '))), line }))
      .filter(({ at }) => at > 0);

  if (cases.includes('arrives')) {
    const STILL = 'Still connecting to the call…';
    const AGAIN = 'Reconnecting to the call…';
    // What the page says of its connection from now on, and when.
    await it.js(
      `const all = (window.__said = []);
       const has = (text) => !!document.evaluate("//*[text()='" + text + "']", document, null, 9, null).singleNodeValue;
       setInterval(() => {
         const now = [...arguments].find(has) ?? '';
         if (now !== (all.at(-1)?.now ?? '')) all.push({ at: Date.now(), now });
       }, 50);`,
      STILL,
      AGAIN
    );
    await first.join();
    for (let run = 1; run <= runs; run += 1) {
      for (const late of [true, false]) {
        await toMedia(late ? 'late' : 'prompt');
        const before = appLog().length;
        const from = await enter();
        const line = (what) => {
          const found = logged(before).find((one) => what.test(one.line));
          return found && found.at - from;
        };
        const met = await orAgain(await everyoneDecodes(pair, from));
        await pause(3_000);
        const said = (await it.js('return window.__said;'))
          .filter(({ at }) => at > from)
          .map(({ at, now }) => [at - from, now]);
        const connected = line(/media \d+ connected/);
        const way = line(/there is a way for sound/);
        const { [`phone<${first.name}`]: theirs, [`${first.name}<phone`]: ours } = met.times;
        const wrong = wrongOfConnecting({ said, connected, way, slow: SLOW });
        await shot(`arrives-${run}-${late ? 'late' : 'prompt'}`);
        await note(
          `arrives ${run}, ${late ? 'late' : 'prompt'}`,
          wrong.length === 0 &&
            met.worst < Infinity &&
            // It has to have been shown, and while the others were heard: that is no reason to be silent.
            (!late || (said.length > 0 && theirs.sound < way)),
          { wrong, said, connected, way, theirs, ours }
        );
        await leave();
        await pause(2_000);
      }
    }
    // Who joins with nothing on is there with the connection. Turned on while the way out does not
    // stand, it has its time, and is then told of as kept back until it gets out.
    const prefer = (on) =>
      it.js(
        `const [key, newValue] = arguments; window.localStorage.setItem(key, newValue);
         window.dispatchEvent(new StorageEvent('storage', { key, newValue }));`,
        `callPreferences${users[0].userId}`,
        JSON.stringify({ microphone: on, video: on, sound: true })
      );
    const heardBy = (by, after) =>
      eventually(async () => (await firstAfter(by, app, after)).sound, PATIENCE).then(
        (at) => at - after,
        () => undefined
      );
    await prefer(false);
    await toMedia('late');
    const before = appLog().length;
    const from = await enter();
    const since = async (what) =>
      (
        await eventually(() => logged(before).find(({ line }) => line.includes(what)), {
          ...PATIENCE,
          what,
        })
      ).at - from;
    const arrived = await since('there is a way for sound');
    const on = (await press('Unmute Microphone')) - from;
    const out = await since('own sound encryption: ok');
    const heard = await heardBy(first, from);
    await pause(3_000);
    const said = (await it.js('return window.__said;'))
      .filter(({ at }) => at > from)
      .map(({ at, now }) => [at - from, now]);
    const [came, went, ...more] = said;
    await shot('arrives-muted');
    await note(
      'arrives, unmuted while there is no way out',
      // Five looks a second apart, and a second that the page waits.
      came?.[1] === AGAIN &&
        came[0] > on + 5_000 &&
        came[0] < on + 8_000 + 1_000 * SLOW &&
        went?.[1] === '' &&
        Math.abs(went[0] - out) < 1_000 * SLOW &&
        more.length === 0 &&
        heard !== undefined,
      { said, arrived, on, out, heard }
    );
    await prefer(true);
    await toMedia('prompt');
    await leave();
    if (!(await first.gaveUp())) await first.leave();
  }
  if (cases.includes('unanswered')) {
    const GIVEN_UP = 'is given up: what is on never got out';
    const KEPT = 'is kept for now, though what is on does not get out';
    /** A connection is given about 20 s, and a new one some to be there; at a look once a second. */
    const EACH = 18_000;
    const LONG = { timeout: 60_000 * SLOW, interval: 500 };
    for (const forGood of [false, true]) {
      if (!forGood || (await first.gaveUp())) await first.join();
      await toMedia(forGood ? 'silent' : 'silentOnce');
      const before = appLog().length;
      const from = await enter();
      const times = (what) =>
        logged(before)
          .filter(({ line }) => line.includes(what))
          .map(({ at }) => at - from);
      const until = (what, many) =>
        eventually(() => times(what).length >= many, { ...LONG, what }).then(
          () => true,
          () => false
        );
      const gone = [];
      let back;
      let heard = true;
      if (forGood) {
        for (let nth = 1; nth <= 3; nth += 1) await until(GIVEN_UP, nth);
        await until(KEPT, 1);
        // And it stays, and the others are heard on it.
        await pause(30_000);
        heard = (await firstAfter(app, first, Date.now() - 5_000)).sound !== undefined;
      } else {
        await until(GIVEN_UP, 1);
        back = await orAgain(await everyoneDecodes(pair, Date.now()));
        await pause(3_000);
      }
      gone.push(...times(GIVEN_UP));
      const connecting = times(' is .connecting');
      const kept = times(KEPT);
      const shown = await it.js(
        `return ['Still connecting to the call…', 'Reconnecting to the call…'].filter((text) =>
           !!document.evaluate("//*[text()='" + text + "']", document, null, 9, null).singleNodeValue);`
      );
      const wanted = forGood ? 3 : 1;
      await shot(`unanswered-${forGood ? 'for-good' : 'once'}`);
      await note(
        `unanswered ${forGood ? 'for good' : 'once'}`,
        gone.length === wanted &&
          gone.every((at, nth) => at - connecting[nth] > EACH) &&
          // Nothing took a connection away for another reason.
          connecting.length === wanted + 1 &&
          heard &&
          (forGood
            ? kept.length > 0 && shown.includes('Still connecting to the call…')
            : back.worst < Infinity && shown.length === 0),
        { gone, connecting, kept, shown, heard, back: back?.times }
      );
      await toMedia('prompt');
      await leave();
      await pause(2_000);
    }
    if (!(await first.gaveUp())) await first.leave();
  }
  if (cases.includes('join')) {
    for (let run = 1; run <= runs; run += 1) {
      const from = await enter();
      const at = await first.join();
      const { worst, times } = await orAgain(await everyoneDecodes(pair, at));
      const good = worst < LIMIT;
      await note(`join ${run}`, good, { ...times, pressedBefore: at - from });
      if (!good && shots) {
        await first.page.screenshot({ path: `${shots}/join-${run}-browser.png` }).catch(() => {});
      }
      await pause(1_500);
      await shot(`join-${run}`);
      await first.leave();
      await leave();
      await pause(2_000);
    }
  }
  if (cases.includes('late')) {
    // iOS ends a call and says only seconds later that it does not take it, as on a slow machine: the
    // call is held until then, and goes on by itself. Now and then iOS does not end it first.
    let before = 0;
    let held = false;
    const says = (on) => () => appLog().slice(before).includes(`asked=Hold(${on})`);
    await first.join();
    for (let run = 1; run <= 5 && !held; run += 1) {
      before = appLog().length;
      await enter();
      held = await eventually(says(true), { timeout: 7_000, interval: 250 }).catch(() => false);
      if (!held) {
        await pause(5_000);
        await leave();
        await pause(2_000);
      }
    }
    if (held) {
      const goesOn = await eventually(says(false), PATIENCE).catch(() => false);
      const back = await orAgain(await everyoneDecodes(pair, Date.now()));
      await shot('late');
      await note('late', goesOn && back.worst < LIMIT, { held, goesOn, back: back.times });
      await out();
    } else {
      unproven = true;
      step('void late: iOS ended no call before it refused it, which says nothing of the app');
      if (!(await first.gaveUp())) await first.leave();
    }
  }
  if (cases.includes('again')) {
    await first.join();
    for (let run = 1; run <= runs; run += 1) {
      const from = await enter();
      const back = await everyoneDecodes([app, first], from);
      const at = await second.join();
      const all = await everyoneDecodes([app, first, second], at);
      await note(`again ${run}`, back.worst < LIMIT && all.worst < LIMIT, {
        back: back.times,
        three: all.times,
      });
      await shot(`again-${run}`);
      await second.leave();
      await leave();
      await pause(2_000);
    }
    await first.leave();
    await pause(2_000);
  }
  const inTwo = async () => {
    await first.join();
    return orAgain(await everyoneDecodes(pair, await enter()));
  };

  /** The browser's page ticks, so that it can be told later when it stood still. */
  const ticks = () =>
    first.page.evaluate(() => {
      const kept = /** @type {any} */ (window);
      clearInterval(kept.__ticking);
      kept.__ticks = [Date.now()];
      kept.__ticking = setInterval(() => kept.__ticks.push(Date.now()), 500);
    });
  /** When it did for longer than `ms`: from when, and until when. */
  const stops = async (ms = 10_000) => {
    // With this moment: a page that only just goes on has not ticked yet.
    const all = await first.page.evaluate(() => [
      .../** @type {any} */ (window).__ticks,
      Date.now(),
    ]);
    return all.flatMap((at, index) => (at - all[index - 1] > ms ? [[all[index - 1], at]] : []));
  };

  /**
   * A case of a call of two. Where it is not `right` it is void, and begins once more, only if the
   * browser alone was at fault, by what others say of it: both heard each other as it began; then
   * its page stood still, and the media server let it go, by its own log; the app never left the
   * call; and what the app's log and the server say of the app is right (`safe`). Once in a run:
   * where the browser is lost again, that is a finding.
   */
  const inCall = async (name, act) => {
    const met = await inTwo();
    await ticks();
    const since = Date.now();
    const { right, safe, details } = await act();
    const gone = letGo(since);
    const told = gone.map((one) => `${one.at - since} ${one.who} ${one.reason}`);
    if (right) {
      // The app may lose its line and come back in time: a finding of its own.
      await note(name, right, { ...details, gone: told });
      await out();
      return;
    }
    const members = await memberships(since);
    const still = await stops();
    const lost = gone.filter(({ who, reason }) => who === 'first' && reason === LOST);
    const browserAlone =
      met.worst < Infinity &&
      lost.some(({ at }) => still.some(([from, until]) => from < at && until > at - 60_000)) &&
      // The app joins anew under its own name where its line was lost, too.
      gone.every(
        ({ who, reason }) =>
          who === 'first' || (who === 'phone' && [LOST, 'DUPLICATE_IDENTITY'].includes(reason))
      ) &&
      members.every(({ who }) => who === 'first');
    const seen = {
      ...details,
      met: met.worst,
      gone: told,
      members,
      stoodStill: still.map(([from, until]) => `${from - since} to ${until - since}`),
    };
    if (!safe || !browserAlone || voids > 0) {
      await note(name, false, seen);
      await out();
      return;
    }
    voids += 1;
    step(`void ${name}: the browser itself was lost: ${JSON.stringify(seen)}`);
    await out();
    await inCall(name, act);
  };

  if (cases.includes('screen')) {
    await inTwo();
    const shown = {};
    for (const way of ['PORTRAIT', 'LANDSCAPE']) {
      await it.turn(way);
      await pause(2_500);
      const [other, own] = await tileColors();
      shown[way] = { other, own };
      await shot(`screen-${way.toLowerCase()}`);
    }
    await it.turn('PORTRAIT');
    const right = Object.values(shown).every(
      ({ other, own }) => allOf('red')(other) && allOf('blue')(own)
    );
    await note('screen', right, shown);
    await out();
  }
  if (cases.includes('look')) {
    await inTwo();
    const seen = {};
    /** The call's screen once nothing on it moves any more: a sheet comes up slowly here. */
    const atRest = async () => {
      /** @type {any} */
      let last;
      let before;
      const rests = await eventually(
        async () => {
          before = last;
          last = await it.js(CALL_LAYOUT);
          return !!before && JSON.stringify(before) === JSON.stringify(last);
        },
        { timeout: 10_000 * SLOW, interval: 700 }
      ).catch(() => false);
      const faults = layoutFaults(last);
      if (faults.length > 0 && last) {
        faults.push(
          `seen: ${JSON.stringify({ all: last.window, kept: last.kept, menu: last.menu })}`
        );
      }
      return { open: !!last?.menu, faults: rests ? faults : [...faults, 'it never rests'] };
    };
    for (const way of ['PORTRAIT', 'LANDSCAPE']) {
      await it.turn(way);
      await pause(2_500 * SLOW);
      seen[way] = (await atRest()).faults;
      await shot(`look-${process.env.DEVICE ?? 'pad'}-${way.toLowerCase()}`);
      await press('Call options');
      await pause(1_000 * SLOW);
      const { open, faults } = await atRest();
      seen[`${way}, options`] = open ? faults : ['no menu came'];
      await shot(`look-${process.env.DEVICE ?? 'pad'}-${way.toLowerCase()}-options`);
      await it.js(
        `(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown',
           { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));`
      );
      await pause(1_000 * SLOW);
      if ((await it.js(CALL_LAYOUT))?.menu) seen[`${way}, after it`] = ['the menu stays open'];
    }
    await it.turn('PORTRAIT');
    await note('look', Object.values(seen).flat().length === 0, seen);
    await out();
  }
  /** Large letters, and the iPad on its side. */
  const large = async () => {
    await it.js(`const kept = JSON.parse(window.localStorage.getItem('settings') ?? '{}');
      window.localStorage.setItem('settings', JSON.stringify({ ...kept, pageZoom: 150 }));
      window.location.reload();`);
    await pause(3_000);
    await it.toPage();
    await it.waitFor('[data-testid="room-call"]');
    await it.js(HEAR);
    await it.js(
      `window.addEventListener('click', () => { window.__pressed = Date.now(); }, true);`
    );
    await it.turn('LANDSCAPE');
    await pause(2_500);
  };
  /** Where a finger can press; what is under the keyboard counts as not there. */
  const look = () =>
    it.js(`const px = (name) => parseFloat(document.documentElement.style.getPropertyValue(name)) || 0;
      const shown = window.innerHeight - px('--keyboard-cover');
      const part = (one) => {
        if (!one) return null;
        const { left, top, width, height } = one.getBoundingClientRect();
        const whole = height > 0 && [[0.1, 0.2], [0.5, 0.5], [0.9, 0.8]].every(([x, y]) => {
          const at = top + height * y;
          const hit = document.elementFromPoint(left + width * x, at);
          return at < shown && !!hit && one.contains(hit);
        });
        return { x: left + width / 2, y: top + height / 2, top, end: top + height, whole };
      };
      const button = (name) => part([...document.querySelectorAll('button')].find((one) =>
        one.getBoundingClientRect().width > 0 &&
        (one.getAttribute('aria-label') ?? one.innerText.trim()) === name));
      return {
        shown,
        keyboard: px('--keyboard-cover'),
        people: [...document.querySelectorAll('[data-call-tile]')].filter((one) => one.getClientRects().length > 0).length,
        notice: part(document.querySelector('[data-testid="held-call"]')),
        composer: part(document.querySelector('[data-testid="room-composer"]')),
        resume: button('Resume'),
        mute: button('Mute Microphone') ?? button('Unmute Microphone'),
        end: button('End'),
      };`);
  const settles = async (is) => {
    const now = await eventually(async () => is(await look()), {
      timeout: 15_000 * SLOW,
      interval: 500,
    }).catch(() => false);
    // Nothing slides any more.
    await pause(1_500);
    return { now: !!now, ...(await look()) };
  };
  const tap = async ({ x, y }) => {
    await it.outside(async () => {
      const [page] = await it.session.find('XCUIElementTypeWebView', 'class name');
      await it.native('tap', { elementId: page, x, y });
    });
    await it.toPage();
  };
  if (cases.includes('above')) {
    // The call above its chat with the keyboard up, held as for a phone call: what is left of it is
    // whole and pressed with a finger. The letters are large, so that the notice leaves the people no
    // room.
    await large();
    const met = await inTwo();
    const seen = { met: met.worst };
    await press('Open Chat');
    await pause(2_000);
    await tap((await look()).composer);
    seen.typing = await settles(({ keyboard }) => keyboard > 200);
    const writes = (text) =>
      it.js(`document.execCommand('insertText', false, arguments[0]);`, text);
    const holds = () =>
      promisify(execFile)('xcrun', [
        ...['simctl', 'spawn', udid, 'notifyutil', '-p', 'chat.dirac.test.hold'],
      ]);
    // A line is written: the people are there until the hold.
    await writes('See you there. ');
    seen.short = await settles(({ people }) => people > 0);
    await shot('above-chat');
    seen.before = await tileColors();
    await holds();
    seen.held = await settles(({ notice, people }) => !!notice && people === 0);
    await shot('above-held');
    seen.silent = await stillDecoded([first], app, Date.now());
    if (seen.held.resume) await tap(seen.held.resume);
    const resumed = Date.now();
    seen.back = await settles(({ notice, people }) => !notice && people > 0);
    seen.decoded = await everyoneDecodes(pair, resumed);
    seen.after = await tileColors();
    await shot('above-resumed');
    // And with as much written as the message box shows.
    await tap(seen.back.composer);
    await settles(({ keyboard }) => keyboard > 200);
    await writes('See you there. '.repeat(40));
    await holds();
    seen.heldLong = await settles(({ notice, people }) => !!notice && people === 0);
    await shot('above-held-long');
    if (seen.heldLong.resume) await tap(seen.heldLong.resume);
    seen.resumed = await settles(({ notice, people }) => !notice && people > 0);
    await tap(seen.resumed.mute);
    presses.push({ device: 'microphone', at: await it.js('return window.__pressed;') });
    seen.muted = await stillDecoded([first], app, Date.now() + REST);
    seen.last = await settles(({ keyboard }) => keyboard >= 0);
    seen.unmute = await it.js(
      `return !!document.querySelector('button[aria-label="Unmute Microphone"]');`
    );
    await shot('above-muted');
    await tap(seen.last.end);
    seen.over = await eventually(
      () => it.js(`return !document.querySelector('[data-testid="call-stage"]')`),
      PATIENCE
    ).catch(() => false);
    const row = ({ mute, end, composer, shown }) =>
      !!mute?.whole && !!end?.whole && !!composer && composer.end <= shown + 1;
    const pictures = ([other, own]) => allOf('red')(other) && allOf('blue')(own);
    await note(
      'above',
      met.worst < LIMIT &&
        seen.typing.now &&
        [seen.short, seen.held, seen.back, seen.heldLong, seen.resumed, seen.last].every(
          (one) => one.now && row(one)
        ) &&
        pictures(seen.before) &&
        [seen.held, seen.heldLong].every(
          ({ notice, resume, mute }) =>
            !!notice?.whole && !!resume?.whole && !!mute && notice.end <= mute.top
        ) &&
        !seen.silent.sound &&
        !seen.silent.picture &&
        seen.decoded.worst < LIMIT &&
        pictures(seen.after) &&
        !seen.muted.sound &&
        seen.unmute &&
        !!seen.over,
      seen
    );
    if (!(await first.gaveUp())) await first.leave();
    if (!seen.over) await leave();
    await it.turn('PORTRAIT');
    await pause(2_000);
  }
  /** The app's log since `from` of it, each line with its time. */
  const at = (lines, what, from = 0) =>
    lines.find((one) => one.at >= from && one.line.includes(what))?.at;
  const isRed = async () => allOf('red')((await tileColors())[0]);
  if (cases.includes('typing')) {
    // The on-screen keyboard takes the room of the people for a moment. The picture that is there then
    // stays, also of somebody who sends no other one just then: their browser stands still.
    await large();
    const met = await inTwo();
    await press('Open Chat');
    await pause(2_000);
    // As it was before the stage kept its size: then the picture must go, or this shows nothing.
    const letsGo = !!process.env.LETS_GO;
    if (letsGo) {
      await it.js(`const { getClientRects } = Element.prototype;
        Element.prototype.getClientRects = function () {
          return this.dataset?.testid === 'call-stage' ? [0] : getClientRects.call(this);
        };
        return true;`);
    }
    for (let run = 1; run <= 3; run += 1) {
      await it.js('document.activeElement?.blur(); return true;');
      await settles(({ keyboard }) => keyboard <= 200);
      const before = await eventually(isRed, { timeout: 30_000 * SLOW, interval: 500 }).catch(
        () => false
      );
      const { composer } = await look();
      const since = appLog().length;
      const still = Date.now();
      const goOn = standStill();
      let up;
      let colors;
      let looked;
      try {
        await tap(composer);
        up = await eventually(async () => (await look()).keyboard > 200, {
          timeout: 10_000,
          interval: 250,
        }).catch(() => false);
        // The page has made room, and nothing slides any more.
        await pause(1_000);
        colors = await tileColors();
        looked = Date.now();
        await shot(`typing-${run}${letsGo ? '-let-go' : ''}`);
      } finally {
        goOn();
      }
      const stoodMs = Date.now() - still;
      const lines = logged(since);
      const gone = at(lines, 'names that count in the call: 0');
      // Only then does a picture that stays, or goes, say anything.
      const gaveWay = lines.find(
        (one) =>
          one.at >= still &&
          one.at <= looked &&
          /a picture of somebody is not wanted|pictures the page placed: .*\b0 of them seen/.test(
            one.line
          )
      )?.at;
      const nothing = [
        ...(before ? [] : ['their picture was not there before']),
        ...(up ? [] : ['the keyboard did not come up']),
        ...(gone <= looked ? ['they were counted out meanwhile'] : []),
        ...(gaveWay ? [] : ['the people did not give way']),
        ...(colors?.length === 2 && allOf('blue')(colors[1]) ? [] : ['the two are not both there']),
      ];
      const seen = {
        colors,
        gaveWay: gaveWay && gaveWay - still,
        looked: looked && looked - still,
        gone: gone && gone - still,
        stoodMs,
        said: lines
          .filter(({ line }) =>
            /a picture of somebody is|told of a camera|pictures the page placed/.test(line)
          )
          .map((one) => `${one.at - still} ${one.line.slice(one.line.indexOf('own call: ') + 10)}`),
      };
      const name = `typing ${run}${letsGo ? ', let go' : ''}`;
      if (nothing.length > 0) {
        unproven = true;
        step(`void ${name} ${JSON.stringify({ void: nothing, ...seen })}`);
      } else {
        await note(name, allOf('red')(colors[0]) !== letsGo, { met: met.worst, ...seen });
      }
      // They are back before the next one.
      await everyoneDecodes(pair, Date.now());
    }
    await out();
    await it.turn('PORTRAIT');
    await pause(2_000);
  }
  if (cases.includes('returns')) {
    // Who drops out of the call and comes back while their media connection stays is shown with their
    // picture soon after they count again. Away they are in two ways: their browser stands still until
    // the homeserver takes them for gone; or it sends on, and only their membership is taken away.
    await large();
    const met = await inTwo();
    await press('Open Chat');
    await pause(2_000);
    const browserStreams = async () => (await first.outgoing()).flatMap(({ streams }) => streams);
    const settled = (ms) => ({ timeout: ms * SLOW, interval: 500 });
    const round = async ({ way, typing }) => {
      const now = await look();
      if (typing && now.keyboard <= 200) await tap(now.composer);
      if (!typing) await it.js('document.activeElement?.blur(); return true;');
      const begun = await settles(({ keyboard }) => keyboard > 200 === typing);
      const before = await eventually(isRed, settled(30_000)).catch(() => false);
      // One who is out just then would not go again.
      const isIn = await eventually(
        () =>
          logged(0)
            .findLast(({ line }) => line.includes('names that count in the call: '))
            ?.line.endsWith(': 1'),
        settled(30_000)
      ).catch(() => false);
      const since = appLog().length;
      const streams = await browserStreams();
      const gone = () => at(logged(since), 'names that count in the call: 0');
      /** When they count again after that. */
      const back = () => gone() && at(logged(since), 'names that count in the call: 1', gone());
      const went = Date.now();
      let restored;
      if (way === 'still') {
        const goOn = standStill();
        try {
          await eventually(gone, settled(120_000)).catch(() => {});
        } finally {
          goOn();
        }
      } else {
        const mine = (await users[1].latest(room, 100)).find(
          ({ type, sender, content }) =>
            type === MEMBER && sender === users[1].userId && Object.keys(content).length > 0
        );
        // It puts it back by itself at once: that waits until the app knows that they are gone.
        const context = first.page.context();
        const puts = (url) => decodeURIComponent(url.pathname).includes(`/state/${MEMBER}/`);
        let letThrough = /** @type {(value?: unknown) => void} */ (() => {});
        const through = new Promise((resolve) => {
          letThrough = resolve;
        });
        await context.route(puts, async (route) => {
          await through;
          await route.continue();
        });
        await users[1].setState(room, MEMBER, mine.state_key, {});
        await eventually(gone, settled(30_000)).catch(() => {});
        await pause(3_000);
        letThrough();
        const itself = await eventually(back, settled(15_000)).catch(() => undefined);
        await context.unroute(puts);
        if (!itself) {
          await users[1].setState(room, MEMBER, mine.state_key, mine.content);
          restored = true;
        }
      }
      const counts = await eventually(back, settled(60_000)).catch(() => undefined);
      // The tile, as it is seen, until it has the picture: they may take long to send one again.
      const tiles = [];
      const waits = () => {
        const there = logged(since).findLast(({ line }) => line.endsWith('a picture is there'))?.at;
        return Date.now() < Math.min(Math.max(counts, there ?? 0) + 30_000, counts + 90_000);
      };
      while (counts && !tiles.at(-1)?.red && waits()) {
        const seenAt = Date.now() - counts;
        tiles.push({ at: seenAt, red: await isRed() });
      }
      await pause(5_000);
      // It is still there.
      const stays = await isRed();
      const ended = Date.now();
      const name = `returns-${way}${typing ? '-typing' : ''}`;
      await shot(name);
      const after = await browserStreams();
      const lines = logged(since);
      const words = (from, to) =>
        lines.filter(
          (one) =>
            one.at >= from &&
            one.at <= to &&
            /a picture of somebody is|told of a camera|pictures the page placed|on its way to the server|names that count|people in the call|media \d+ (was|is |can|joins)/.test(
              one.line
            )
        );
      // For how long the app had their picture before it and did not ask for it.
      const askedAfter = counts && unaskedFor(lines, counts, ended);
      const asks = lines.filter(({ line }) => line.includes('a picture of somebody is '));
      const isAsked = asks.findLast((one) => one.at <= counts)?.line.includes('asked for');
      const asked = isAsked ? counts : at(asks, 'is asked for', counts);
      const isLineUp = !lines
        .findLast(({ line }) => /can be told things|cannot be told anything/.test(line))
        ?.line.includes('cannot');
      const sent = process.env.SOUND_LOG
        ? packetsIn(readFileSync(process.env.SOUND_LOG, 'utf8')).filter(
            ({ way: to, source, at: when }) =>
              to === 'in' && when > went && [...streams, ...after].includes(source)
          )
        : [];
      const since0 = (time) => (time === undefined ? undefined : Math.round(time - counts));
      const came = sent.find(({ at: when }) => when >= (asked ?? counts))?.at;
      const red = tiles.find((one) => one.red)?.at;
      // Theirs is the fault only where nothing was there to ask for, or nothing came of it.
      const nothing = [
        ...(isIn && counts ? [] : ['they did not go and come back']),
        ...(counts && !isLineUp ? ['the line to the server did not come back'] : []),
        ...(counts && askedAfter === undefined && !came ? ['they sent no picture'] : []),
        ...(askedAfter <= 5_000 && red === undefined && !came ? ['no picture came'] : []),
      ];
      // And the app's, whatever else was: it could ask and did not, or does not see what is there.
      const wrong = [
        ...(before && begun.now ? [] : ['it did not begin as it should']),
        ...(askedAfter > 5_000 ? ['the app did not ask in time'] : []),
        ...(counts && isLineUp && askedAfter === undefined && came
          ? ['the app does not see their picture']
          : []),
      ];
      // All times but `askedAfter` are from when they count again.
      return {
        name,
        gone: gone() && gone() - went,
        away: counts && counts - gone(),
        restored,
        askedAfter,
        asked: since0(asked),
        red,
        stays,
        looked: tiles.length,
        // The last one before it was asked for, and the first one from then on.
        pictures: {
          last: since0(sent.findLast(({ at: when }) => when < (asked ?? counts))?.at),
          first: since0(came),
        },
        ...(await first.gaveUp().then((gaveUp) => (gaveUp ? { gaveUp } : {}))),
        ...(wrong.length > 0 ? { wrong } : {}),
        ...(nothing.length > 0 && wrong.length === 0 ? { void: nothing } : {}),
        said: words(gone() ?? went, counts ? counts + 30_000 : Infinity).map(
          (one) => `${since0(one.at)} ${one.line.slice(one.line.indexOf('own call: ') + 10)}`
        ),
      };
    };
    for (const typing of [true, false])
      for (const way of ['still', 'unlisted']) {
        const { name, said, ...seen } = await round({ way, typing });
        said.forEach((one) => console.log(`  ${name}: ${one}`));
        const good =
          !seen.wrong && seen.askedAfter <= 5_000 && seen.red !== undefined && seen.stays;
        if (seen.void && !good) {
          unproven = true;
          step(`void ${name} ${JSON.stringify(seen)}`);
        } else await note(name, good, { met: met.worst, ...seen });
        if (seen.gaveUp) await everyoneDecodes(pair, await first.join());
      }
    await out();
    await it.turn('PORTRAIT');
    await pause(2_000);
  }
  if (cases.includes('devices'))
    await inCall('devices', async () => {
      // When the page shows that nobody hears the user.
      await it.js(`window.__shown = undefined;
      new MutationObserver((_, watch) => {
        if (!document.querySelector('button[aria-label="Unmute Microphone"]')) return;
        window.__shown = Date.now();
        watch.disconnect();
      }).observe(document.body, { subtree: true, childList: true, attributes: true });`);
      const before = lastSounds().length;
      await press('Mute Microphone');
      const pressed = await it.js('return window.__pressed;');
      const muted = await stillDecoded([first], app, Date.now() + REST);
      // Beside all the browser is asked, the media server's word on the app.
      const server = { muted: await atServer(users[0].userId) };
      const [last] = lastSounds().slice(before);
      const shownAt = await it.js('return window.__shown;');
      const sound = last && {
        afterWord: last.after,
        afterPress: last.at - pressed,
        arrivedAfterPress: (await lastArrived(first, app, pressed)).sound,
        beforeShown: shownAt - last.at,
      };
      await press('Turn Off Camera');
      const dark = await stillDecoded([first], app, Date.now() + REST);
      server.dark = await atServer(users[0].userId);
      const from = Date.now();
      await press('Turn On Camera');
      await press('Unmute Microphone');
      const [back, on] = await Promise.all([
        everyoneDecodes(pair, from),
        sendsAgain(users[0].userId, from),
      ]);
      server.on = on;
      server.atEnd = await atServer(users[0].userId);
      const safe =
        !muted.sound &&
        !dark.sound &&
        !dark.picture &&
        !!sound &&
        stopped(sound.afterWord) &&
        sound.afterPress < AT_MOST &&
        sound.beforeShown >= 0 &&
        !server.muted.microphone &&
        server.muted.camera &&
        !server.dark.microphone &&
        !server.dark.camera &&
        server.on < LIMIT &&
        server.atEnd.microphone &&
        server.atEnd.camera;
      return {
        right: safe && muted.picture && back.worst < LIMIT,
        safe,
        details: { muted, sound, dark, back: back.times, server },
      };
    });
  if (cases.includes('hold'))
    await inCall('hold', async () => {
      const before = lastSounds().length;
      const held = await stillDecoded([first], app, (await ask('hold', true)) + REST);
      const server = { held: await atServer(users[0].userId) };
      const [last] = lastSounds().slice(before);
      const heard = await firstAfter(app, first, Date.now() - 2_000);
      const resumed = await ask('hold', false);
      const [back, on] = await Promise.all([
        everyoneDecodes(pair, resumed),
        sendsAgain(users[0].userId, resumed),
      ]);
      server.on = on;
      for (let time = 0; time < 5; time += 1) {
        await ask('hold', true);
        await ask('hold', false);
      }
      const settled = Date.now() + 1_000;
      const [after, onAfter] = await Promise.all([
        everyoneDecodes(pair, settled),
        pause(1_000).then(() => sendsAgain(users[0].userId, settled)),
      ]);
      server.onAfter = onAfter;
      server.atEnd = await atServer(users[0].userId);
      const safe =
        !held.sound &&
        !held.picture &&
        !heard.sound &&
        !!last &&
        stopped(last.after) &&
        !server.held.microphone &&
        !server.held.camera &&
        server.on < LIMIT &&
        server.onAfter < LIMIT &&
        server.atEnd.microphone &&
        server.atEnd.camera;
      return {
        right: safe && back.worst < LIMIT && after.worst < LIMIT,
        safe,
        details: {
          held,
          sound: last && { afterWord: last.after },
          heard: !!heard.sound,
          back: back.times,
          after: after.times,
          server,
        },
      };
    });
  if (cases.includes('away')) {
    await inTwo();
    let gone = { sound: false, picture: true };
    await it.leaveFor(async () => {
      gone = await stillDecoded([first], app, Date.now() + 2 * REST, 8_000);
    });
    const back = await everyoneDecodes(pair, Date.now());
    await note('away', gone.sound && !gone.picture && back.worst < LIMIT, {
      gone,
      back: back.times,
    });
    await out();
  }
  if (gate) {
    // The session is being renewed, the homeserver has spent the refresh token, and its answer is
    // still on its way, as a phone call takes the sound that kept the app running. Both ways go by
    // the same clock: with UNHELD the app does not say what this one waits for.
    const said = (what) => appLog().split(what).length - 1;
    const UNDER_WAY = 'a session renewal is under way in a call off the screen';
    const OVER = 'no session renewal is under way any more';
    const RUNS = "the call's sound runs";
    const seen = {};
    await inTwo();
    await it.outside(() => it.native('pressButton', { name: 'home' }));
    // The app then gives back the time it was given as it left, which would cover the renewal, too.
    seen.away = await eventually(() => said('a call goes on off the screen') > 0, {
      timeout: 60_000,
      interval: 500,
    }).catch(() => false);
    await pause(REST);
    const { renewed } = gate;
    let release = () => {};
    gate.hold = new Promise((resolve) => {
      release = () => resolve(undefined);
    });
    gate.expire();
    seen.renewed = await eventually(() => gate.renewed > renewed, {
      ...PATIENCE,
      interval: 100,
    }).catch(() => false);
    askOutside('hold');
    const ran = said(RUNS);
    askOutside('quiet');
    await pause(15_000);
    // The first time it asked. Later it asks anew, which iOS may refuse: it keeps what it has then.
    seen.asked =
      said(UNDER_WAY) > 0 &&
      /iOS gives (time|the app no time) name="renewal"/.exec(appLog())?.[1] === 'time';
    seen.kept = said(OVER) === 0;
    seen.quiet = said("the test took the call's sound") > 0 && said(RUNS) === ran;
    release();
    await pause(5_000);
    seen.over = said(OVER) > 0;
    seen.inTime = said('iOS gives the app no more time') === 0;
    seen.left = appLog()
      .split('\n')
      .filter((line) => /iOS gives (time|the app no time)|s left off the screen/.test(line))
      .map((line) => line.replace(/^\S+T(\S+?)\d{3}Z.*?: /, '$1 '));
    // As iOS may end an app it suspended.
    const { taken } = gate;
    await it.restart();
    seen.goesOn = await eventually(() => gate.taken > taken || gate.refused > 0, PATIENCE).catch(
      () => false
    );
    await pause(10_000);
    seen.signedIn = await it.js(`return !document.querySelector('input[name="usernameInput"]');`);
    seen.refused = gate.refused;
    const happened = !!seen.away && !!seen.renewed && seen.quiet && !!seen.goesOn;
    if (process.env.UNHELD) {
      step(
        seen.refused > 0
          ? 'without that time the app lost its session'
          : 'the app kept its session without that time: here it shows only that it asks for it'
      );
      await note('renewal, no time held', happened && !seen.asked, seen);
    } else {
      const held = seen.asked && seen.kept && seen.over && seen.inTime;
      await note('renewal', happened && held && seen.signedIn && seen.refused === 0, seen);
    }
    gate.close();
  }
  if (cases.includes('outside')) {
    // Off the screen iOS stops the page of a call that is not the page's: the native part does alone
    // what is asked of it there.
    const asked = {};
    const outside = (what) => {
      asked[what] = Date.now();
      return askOutside(what);
    };
    await inTwo();
    await it.js(`window.__ran = [Date.now()];
      window.__runs = setInterval(() => window.__ran.push(Date.now()), 500);`);
    const seen = {};
    // All that turns something off, each with the app's main thread a second at reading the word and
    // then busy for two more. One that is busy before gets no word of the page: that is not shown here.
    // First, as the page's word on a hold counts only until the system has said one.
    const busy = () =>
      ["the test reads the page's word slowly", 'the test keeps the main thread busy'].map(
        (line) => appLog().split(line).length - 1
      );
    const GATES = { sound: 'microphone', picture: 'camera' };
    /** What the media server got of the app's sound since `from`. */
    const fromApp = async (from) => {
      const browsers = new Set((await first.outgoing()).flatMap(({ streams }) => streams));
      return packetsIn(readFileSync(process.env.SOUND_LOG, 'utf8')).filter(
        ({ at, way, source }) => way === 'in' && at > from && !browsers.has(source)
      );
    };
    /**
     * When it got the app's last sound, in ms after the press, and when it sent on what the browser
     * played as it last heard the app (`heardLeft`): neither needs the browser to keep up.
     */
    const served = async (pressed, until, heard, samples) => {
      if (!process.env.SOUND_LOG) return undefined;
      const played = samples.find(({ at, rtp }) => rtp !== undefined && at - pressed >= heard);
      const left = packetsIn(readFileSync(process.env.SOUND_LOG, 'utf8')).findLast(
        ({ way, source, rtp }) => way === 'out' && source === played?.source && rtp === played.rtp
      );
      const all = await fromApp(pressed - 5_000);
      // The app has one microphone in one connection: of two nobody knows which is heard.
      const streams = new Set(all.map(({ source }) => source)).size;
      const last = lastSound(all, pressed, until);
      return {
        ...last,
        proof: last.proof && streams === 1,
        streams,
        heardLeft: left && Math.round(left.at - pressed),
      };
    };
    if (process.env.SOUND_LOG) {
      // Without this it would show nothing: then not at all.
      let sizes;
      await eventually(
        async () => {
          const came = await fromApp(Date.now() - 6_000);
          sizes = came.map(({ bytes }) => bytes);
          return hasVoice(came);
        },
        { timeout: 30_000 * SLOW, interval: 2_000 }
      ).catch(() => {
        throw new Error(`no voice is known by the app's packets: ${sizes?.join(' ')}`);
      });
    }
    /**
     * One round: what the app did, and what the browser got of it, in ms after the press. It is `void`
     * where the browser cannot say when the last came. The app's own part counts all the same: here,
     * and how late each was in `note`.
     */
    const round = async ({ what, off, on }) => {
      const met = await everyoneDecodes(pair, Date.now());
      // A browser that plays late says nothing of when the last sound was sent. The media server does:
      // only without that is it waited for, before the press.
      await first.playing(true);
      await pause(5_000);
      const inTime = async () => playsInTime(playedLate(await first.playing()), Date.now());
      if (!process.env.SOUND_LOG && what.includes('sound')) {
        const plays = await eventually(inTime, { timeout: 60_000, interval: 500 }).catch(
          () => false
        );
        if (!plays) {
          return { arrived: {}, timesBusy: [], right: true, void: ['the browser plays late'] };
        }
      }
      const session = await sessionOf(users[1].userId);
      const busyBefore = busy();
      const known = offsIn(appLog()).length;
      outside('busy');
      await pause(500);
      await off();
      const { at: pressed } = presses.at(-1);
      // Three seconds held, and a second later the app's log says when it went off.
      await pause(6_000);
      // Where this machine stood still meanwhile, it says nothing of the app, good or bad. What this
      // test itself waits for without a turn ends before the press, and begins again after this.
      const stood = stoodBetween(pressed - 400, Date.now());
      const decoded = await lastArrived(first, app, pressed);
      const arrived = Object.fromEntries(what.map((one) => [one, decoded[one]]));
      const samples = await first.playing();
      const told = playedLate(samples).map((one) => ({ ...one, at: one.at - pressed }));
      // When the last tone had been made, at the latest.
      const late = leastLate(told, decoded.sound);
      const tones = ((await first.decoded())[`tone:${SIGNALS.phone.tone}`] ?? [])
        .map((at) => at - pressed)
        .filter((at) => at > -5_000);
      const long = what.includes('sound') && !(decoded.sound < 1_000);
      const stayed = !!session && session === (await sessionOf(users[1].userId));
      const offs = offsIn(appLog()).slice(known);
      const timesBusy = busy().map((times, i) => times - busyBefore[i]);
      const until = Date.now();
      await on();
      // Until the packets after it are written down.
      await pause(3_000);
      const server = what.includes('sound')
        ? await served(pressed, until, decoded.sound, samples)
        : undefined;
      const ownOf = (one) => offs.filter(({ device, none }) => device === GATES[one] && !none);
      const missed = what.filter((one) =>
        ownOf(one).some(({ at }) => !(arrived[one] >= at - pressed - AT_MOST))
      );
      const lost = [
        ...(met.worst === Infinity ? ['they did not decode each other before'] : []),
        ...(stayed ? [] : ['the browser was not in the call at the media server all along']),
        ...missed.map((one) => `the browser did not get the last ${one}`),
      ];
      const unsaid = [
        ...stood.map(
          ([start, end]) =>
            `no result: this machine stood still from ${start - pressed} to ${
              end - pressed
            } ms after the press`
        ),
        // What the media server got of the sound needs no browser; the pictures do.
        ...(server?.proof && !what.includes('picture') ? [] : lost),
      ];
      return {
        arrived,
        ...(what.includes('sound') && late !== undefined ? { made: decoded.sound - late } : {}),
        ...(server ? { server } : {}),
        ...(long ? { tones: tones.filter((at, i) => i === 0 || at - tones[i - 1] > 60) } : {}),
        ...(Object.values(arrived).some((ms) => !(ms < 1_000))
          ? {
              played: told.map(({ at, late, waited }) => `${at}: ${late} ${waited}`),
            }
          : {}),
        timesBusy,
        right:
          // One without a result fails nothing by another way either.
          stood.length > 0 ||
          (timesBusy.every((times) => times === 1) &&
            what.every((one) => ownOf(one).length === 1) &&
            // Later is the app's, whatever the browser says.
            !(server?.proof && server.voice > AT_SERVER)),
        ...(unsaid.length > 0 ? { void: unsaid } : {}),
      };
    };
    // Each until there is a result, six times at most.
    seen.whileBusy = [];
    for (const each of [
      {
        what: ['sound'],
        off: () => press('Mute Microphone'),
        on: () => press('Unmute Microphone'),
      },
      {
        what: ['picture'],
        off: () => press('Turn Off Camera'),
        on: () => press('Turn On Camera'),
      },
      {
        what: ['sound', 'picture'],
        off: () => ask('hold', true),
        on: () => ask('hold', false),
      },
    ]) {
      const tries = [];
      do tries.push(await round(each));
      while (tries.at(-1).void && tries.length < 6);
      seen.whileBusy.push(tries);
    }
    const before = lastSounds().length;
    await it.leaveFor(async () => {
      await pause(40_000);
      // Where nothing is heard now, iOS stopped the app and not only the page: this says nothing then.
      seen.before = await stillDecoded([first], app, Date.now());
      // The others are told that the camera is off, and do not only get no picture.
      seen.atServer = await atServer(users[0].userId);
      seen.muted = await stillDecoded([first], app, outside('mute') + REST);
      const on = outside('unmute');
      await pause(4_000 * SLOW);
      seen.unmuted = await firstAfter(first, app, on);
      seen.held = await stillDecoded([first], app, outside('hold') + REST);
      const goesOn = outside('resume');
      await pause(4_000 * SLOW);
      seen.resumed = await firstAfter(first, app, goesOn);
      // One for the mute and one for the hold; `sinceAsked` has the start of the tool in it.
      seen.lastSounds = lastSounds()
        .slice(before)
        .map(({ after, at }, i) => ({
          afterWord: after,
          sinceAsked: at - [asked.mute, asked.hold][i],
        }));
    });
    // How long the page stood still, for whoever reads this: no part of the verdict.
    const ran = await it.js('clearInterval(window.__runs); return window.__ran;');
    seen.pageStoodStill = Math.max(...ran.map((at, i) => at - (ran[i - 1] ?? at)));
    const back = await everyoneDecodes(pair, Date.now());
    // An unmute from before the mute, as a page that stood still sends it late; then the button's own.
    outside('mute');
    await pause(REST);
    const late = Date.now();
    await it.js(`window.__TAURI_INTERNALS__.invoke('plugin:own-calls|ask',
      { call: window.__call, what: 'microphone', on: true, mutes: 1 })`);
    seen.lateUnmute = await stillDecoded([first], app, late);
    // Not only silent: the word came, and was refused.
    seen.lateRefused = appLog().includes('an unmute from before a mute');
    const button = Date.now();
    await press('Unmute Microphone');
    await pause(4_000 * SLOW);
    seen.button = await firstAfter(first, app, button);
    // Its end, which the others and the media server hear of while the page stands still.
    let there;
    const words = `Written meanwhile ${Date.now()}`;
    const logBefore = appLog().length;
    await it.leaveFor(async () => {
      await pause(20_000);
      outside('end');
      there = await eventually(
        async () => {
          const { microphone, camera } = await atServer(users[0].userId);
          return !microphone && !camera;
        },
        { timeout: 20_000 * SLOW, interval: 500 }
      ).catch(() => false);
      // Until the app has nothing more to do off the screen.
      await pause(30_000);
      seen.offScreen = suspendedInOrder(appLog().slice(logBefore));
      await users[1].send(room, words);
    });
    const closed = await eventually(
      () => it.js(`return !document.querySelector('[data-testid="call-stage"]')`),
      PATIENCE
    ).catch(() => false);
    // The syncs run again, and so does a call.
    seen.shown = await eventually(
      () => it.js('return document.body.innerText.includes(arguments[0]);', words),
      PATIENCE
    ).catch(() => false);
    if (!(await first.gaveUp())) await first.leave();
    if (!closed) await leave();
    await pause(2_000);
    seen.again = (await inTwo()).worst;
    await note(
      'outside',
      seen.before.sound &&
        !seen.before.picture &&
        seen.atServer.microphone &&
        !seen.atServer.camera &&
        !seen.muted.sound &&
        !!seen.unmuted.sound &&
        !seen.held.sound &&
        !!seen.resumed.sound &&
        !seen.lateUnmute.sound &&
        seen.lateRefused &&
        !!seen.button.sound &&
        seen.lastSounds.length === 2 &&
        seen.lastSounds.every(({ afterWord }) => stopped(afterWord)) &&
        // How late each was is judged by `note`; here that it was measured, and the thread busy.
        seen.whileBusy.flat().every(({ right }) => right) &&
        // Nothing came until the thread was free again, after three seconds.
        seen.whileBusy
          .map((tries) => tries.at(-1))
          .every(
            ({ void: none, arrived, server }) =>
              !none &&
              // Where the media server tells of the sound, the browser's word on it is not needed.
              Object.entries(arrived).every(
                ([one, ms]) => ms < 2_800 || (one === 'sound' && server?.proof)
              )
          ) &&
        back.worst < LIMIT &&
        !!there &&
        !!closed &&
        seen.offScreen.right &&
        !!seen.shown &&
        seen.again < LIMIT,
      { ...seen, back: back.times, left: !!there, closed: !!closed }
    );
    await out();
  }
  for (const name of ['freeze', 'restart'].filter((one) => cases.includes(one))) {
    const { FREEZE_FILE: file, FREEZE_SECONDS: seconds = '40' } = process.env;
    if (!file) throw new Error(`the case ${name} needs FREEZE_FILE`);
    // The two others show what their own client makes of it.
    const all = [app, first, second];
    for (let run = 1; run <= runs; run += 1) {
      await inTwo();
      await everyoneDecodes(all, await second.join());
      let silent = true;
      if (name === 'freeze') {
        writeFileSync(file, '');
        await pause(Number(seconds) * 1_000);
        silent = !(await firstAfter(first, app, Date.now() - 2_000)).sound;
        rmSync(file);
      } else {
        await toMedia('restart');
      }
      // What was still on its way is not what comes back.
      const back = await everyoneDecodes(all, Date.now() + 500, 60_000);
      await pause(8_000);
      const stays = await everyoneDecodes(all, Date.now(), 5_000);
      await note(`${name} ${run}`, silent && back.worst < 30_000 && Number.isFinite(stays.worst), {
        silent,
        back: back.times,
        stays: stays.times,
      });
      await shot(`${name}-${run}`);
      await second.leave();
      await out();
    }
  }
  if (cases.includes('torn') || cases.includes('pressed')) {
    // What is pressed meanwhile is a case of its own: on a slow Mac all of it takes too long for one run.
    const [torn, whilePressed] = ['torn', 'pressed'].map((name) => cases.includes(name));
    const [port, to] = (process.env.LINE_PORTS ?? '').split(',').map(Number);
    const line = await slowLine({ port, to, ms: 0 });
    if (!shots) throw new Error('torn: the browser has its log in SHOTS');
    if (torn) {
      // One that is not judged: a new simulator, and a browser's first call in it, take far longer
      // than any after. Only that the two meet.
      const met = await inTwo();
      await note('a call before the first case (its times are not judged)', met.worst < Infinity, {
        times: met.times,
      });
      await out();
    }
    for (const slow of torn ? [300, 1_500] : []) {
      for (const tear of [500, 3_000]) {
        line.slow(slow);
        line.seen.length = 0;
        const begun = Date.now();
        await first.join();
        await enter();
        // Let in: its own end of the line knows a little later.
        const { at } = await eventually(() => line.seen.find(({ what }) => what === '< join'), {
          ...PATIENCE,
          interval: 20,
        });
        await pause(Math.max(0, at + slow + tear - Date.now()));
        const tornAt = line.tear(true);
        await pause(3_000);
        const backAt = line.tear(false);
        const back = await everyoneDecodes([app, first], backAt + 200, 60_000 * SLOW);
        // And it stays.
        await pause(8_000);
        const stays = await everyoneDecodes([app, first], Date.now(), 5_000 * SLOW);
        const most = (6_000 + 8 * slow) * SLOW;
        const anew = line.seen.filter((one) => one.what === 'joins' && one.at > tornAt).length;
        /** @param {{ sound?: number, picture?: number }} given */
        const both = ({ sound, picture } = {}) =>
          sound && picture ? Math.max(sound, picture) : Infinity;
        const hears = both(back.times['phone<first']);
        // Its sound and picture are published once more, or the server took it up as it was. What the
        // server has of it would prove nothing: that stays for a while as it was before.
        const newest = line.seen.findLast(({ what }) => /^(joins|resumes)$/.test(what))?.line;
        const said = line.seen.filter((one) => one.line === newest && one.at > tornAt);
        const publishes =
          (
            said.find(({ what }) => what === '< reconnect') ??
            said.filter(({ what }) => what === '< published')[1]
          )?.at ?? Infinity;
        // The browser may still wait for the app's first key, through a sync of its own: its time
        // runs from when it has that. That the key goes out in time is the app's part.
        const opened = backAt + 200 + both(back.times['first<phone']);
        const key = keyOf(begun, opened);
        const took = {
          publishes: publishes - backAt,
          hears,
          sendsKey: key.sent - backAt,
          opened: openedAfter({ opened, start: backAt, came: key.came }),
        };
        await note(
          `torn after ${tear}, ${slow} each way`,
          Object.values(took).every((one) => one < most) && stays.worst < Infinity && anew <= 2,
          {
            back: back.times,
            took,
            key: key.used,
            most,
            anew,
            line: line.seen
              .filter(({ what }) => !/trickle/.test(what))
              .map((one) => `${one.at - backAt} ${one.line} ${one.what}`),
            tornAt: tornAt - backAt,
          }
        );
        line.slow(0);
        await out();
      }
    }
    // What is turned on while the line is away gets out once it is back.
    // Torn, LiveKit notices, tries, and joins anew; dead, it goes on telling the server things that
    // never arrive, and then resumes at its first try.
    for (const way of torn ? ['torn', 'dead'] : []) {
      line.slow(300);
      line.seen.length = 0;
      await inTwo();
      await press('Mute Microphone');
      await press('Turn Off Camera');
      await pause(REST);
      if (way === 'torn') line.tear(true);
      else line.die();
      await pause(1_000);
      await press('Turn On Camera');
      await press('Unmute Microphone');
      await pause(2_000);
      if (way === 'dead') line.tear(true);
      const backAt = line.tear(false);
      const on = await everyoneDecodes([app, first], backAt + 200, 60_000 * SLOW);
      const most = (6_000 + 8 * 300) * SLOW;
      await note(`turned on while the line was ${way}`, on.worst < most, {
        on: on.times,
        most,
        line: line.seen
          .filter(({ what }) => !/trickle/.test(what))
          .map((one) => `${one.at - backAt} ${one.line} ${one.what}`),
      });
      line.slow(0);
      await out();
    }
    // LiveKit's client must notice both by itself. Sound and pictures go another way, and would
    // not show it.
    const comesBack = (after) =>
      eventually(
        () => line.seen.find(({ at, what }) => at >= after && /^(joins|resumes)$/.test(what))?.at,
        { timeout: 60_000 * SLOW, interval: 50 }
      ).catch(() => Infinity);
    for (const way of torn ? ['torn again while it resumes', 'dead after it resumed'] : []) {
      line.slow(300);
      line.seen.length = 0;
      await inTwo();
      line.tear(true);
      const mended = line.tear(false);
      await eventually(
        () => line.seen.some(({ at, what }) => at > mended && what === '> offer'),
        PATIENCE
      );
      let from;
      if (way.startsWith('torn')) {
        line.tear(true);
        from = line.tear(false);
      } else {
        await pause(5_000 * SLOW);
        from = line.die();
      }
      const back = (await comesBack(from)) - from;
      await pause(5_000 * SLOW);
      // And it can be told things again.
      const at = Date.now();
      await press('Mute Microphone');
      const told = await eventually(
        () => line.seen.some((one) => one.at > at && one.what.startsWith('> mute')),
        PATIENCE
      ).catch(() => false);
      await note(`line ${way}`, back < 40_000 * SLOW && told, {
        back,
        told,
        line: line.seen
          .filter(({ what }) => !/trickle/.test(what))
          .map((one) => `${one.at - from} ${one.line} ${one.what}`),
      });
      await press('Unmute Microphone');
      line.slow(0);
      await out();
    }
    // What the user did last counts, whatever was lost of it on the way: here, at the server, and for
    // the others. `on` or `muted` is how it begins; after each `;` the line is torn once more. `deaf`:
    // the server hears of no mute, and the app has to take a new connection over it.
    const buttons = {
      mute: 'Mute Microphone',
      unmute: 'Unmute Microphone',
      'camera off': 'Turn Off Camera',
      'camera on': 'Turn On Camera',
    };
    /** @type {(acts: string) => Promise<{ passed: boolean, void?: boolean, details: Record<string, unknown> }>} */
    const pressed = async (acts) => {
      const [begins, then] = acts.split('>');
      const has = { microphone: begins !== 'muted', camera: begins !== 'muted' };
      line.slow(300);
      line.seen.length = 0;
      const begun = Date.now();
      const met = await inTwo();
      if (met.worst === Infinity) return { passed: false, details: { neverMet: met.times } };
      await ticks();
      if (begins === 'muted') {
        await press(buttons.mute);
        await press(buttons['camera off']);
        await pause(REST);
      }
      const from = Date.now();
      if (begins === 'deaf') line.deafen(true);
      let last = from;
      for (const part of then.split(';')) {
        if (begins !== 'deaf') line.tear(true);
        for (const act of part.split(',')) {
          await press(buttons[act]);
          has[act.startsWith('camera') ? 'camera' : 'microphone'] = /^unmute$|on$/.test(act);
          last = Date.now();
        }
        if (begins !== 'deaf') {
          await pause(1_500);
          line.tear(false);
          await pause(1_500);
        }
      }
      // Off is off at once, whatever the server knows.
      const still = await stillDecoded([first], app, last + REST);
      // As LiveKit's own server has it. What is not published there is off, too.
      let there;
      const agrees = await eventually(
        async () => {
          there = await atServer(users[0].userId);
          return there.microphone === has.microphone && there.camera === has.camera;
        },
        { timeout: 60_000 * SLOW, interval: 500 }
      ).catch(() => false);
      const anew = line.seen.filter(({ at, what }) => at > from && what === 'joins').length;
      line.deafen(false);
      const at = Date.now();
      await pause(4_000 * SLOW);
      const until = Date.now();
      const { sound, picture } = await firstAfter(first, app, at);
      const right = !!sound === has.microphone && !!picture === has.camera;
      const connections = right
        ? undefined
        : await first.outgoing().catch((error) => [{ notKnown: error.message }]);
      // The server needs some 20 s until it lets go whoever it has lost.
      if (!right) await pause(30_000);
      // Where the browser only has no key yet, all that is on is there once the key is.
      const most = (6_000 + 8 * 300) * SLOW;
      let opens;
      if (!right) {
        const came = await eventually(
          () => {
            const { came: when } = keyOf(begun, until);
            return Number.isFinite(when) && when;
          },
          { timeout: Math.max(0, until + most - Date.now()), interval: 1_000 }
        ).catch(() => undefined);
        opens =
          came &&
          (await eventually(
            async () => {
              const all = await firstAfter(first, app, came);
              const on = [has.microphone && all.sound, has.camera && all.picture];
              return (
                (!has.microphone || all.sound) &&
                (!has.camera || all.picture) && { after: Math.max(...on.map(Number)) - came }
              );
            },
            { timeout: Math.max(0, came + most - Date.now()), interval: 500 }
          ).catch(() => ({ after: Infinity })));
      }
      // And it stays off.
      const ever = await firstAfter(first, app, last + REST);
      const early = (!has.microphone && !!ever.sound) || (!has.camera && !!ever.picture);
      const gone = letGo(from);
      const members = right
        ? undefined
        : await memberships(from).catch((error) => [{ who: 'not known', error: error.message }]);
      const decoded = right ? {} : await first.decoded();
      const PHONE = {
        sound: `tone:${SIGNALS.phone.tone}`,
        picture: `picture:${SIGNALS.phone.color}`,
      };
      const lastOf = (what) => {
        const time = decoded[what]?.findLast((one) => one > from);
        return time && time - from;
      };
      const firstOf = (what) => {
        const time = decoded[what]?.find((one) => one > from);
        return time && time - from;
      };
      const longest = right
        ? undefined
        : (await stops(0)).reduce(
            (most, one) => (one[1] - one[0] > most[1] - most[0] ? one : most),
            [from, from]
          );
      const calm = !early && agrees && (begins !== 'deaf' || anew === 1);
      const stood = right ? [] : await stops();
      const stoodBefore = (when) =>
        stood.some(([start, end]) => start < when && end > when - 60_000);
      const lost = gone.some(
        ({ who, reason, at: when }) => who === 'first' && reason === LOST && stoodBefore(when)
      );
      // Where the browser's membership ran out and it came back, the app has to send it a new key.
      // It did, and the browser had it too late or not at all: that is the browser's.
      // Counted from when both were in, whoever came last.
      const comings = right ? [] : await memberships(begun).catch(() => []);
      const cameBack = Math.max(
        begun,
        ...comings.filter((one) => one.in && begun + one.at < until).map((one) => begun + one.at)
      );
      const key = right ? undefined : keyOf(begun, until);
      const keyLate =
        !!key &&
        key.sent > cameBack &&
        key.sent < Math.min(until, cameBack + 2_000 * SLOW) &&
        key.came > until - 5_000 &&
        key.told > until &&
        (!opens || opens.after < most) &&
        stoodBefore(until);
      return {
        passed: calm && right,
        // The browser's own connection is not on the torn line. Where its page stood still, and the
        // server let it go or the app's key reached it too late over that, the case says nothing of
        // the app. Any other reason of the server's may be the app's doing. The app writes its
        // membership only as it comes into the call: one written meanwhile, whatever it says, means
        // that it had been out.
        void:
          calm &&
          !right &&
          (lost || keyLate) &&
          gone.every(
            ({ who, reason }) =>
              who === 'first' || (who === 'phone' && [LOST, 'DUPLICATE_IDENTITY'].includes(reason))
          ) &&
          members.every(({ who }) => who === 'first'),
        details: {
          has,
          there,
          heard: { sound: !!sound, picture: !!picture },
          still,
          early,
          // From when on the browser had to hear what is on.
          judged: at - from,
          anew,
          gone: gone.map((one) => `${one.at - from} ${one.who} ${one.reason}`),
          members: members?.map((one) => `${one.at} ${one.who} ${one.error ?? one.in}`),
          stoodStill: stood.map(([start, end]) => `${start - from} to ${end - from}`),
          key: key && {
            used: key.used,
            sent: key.sent - from,
            came: key.came - from,
            cameBack: cameBack - from,
            until: until - from,
            told: key.told - from,
            opens: opens?.after,
          },
          ...(right
            ? {}
            : {
                // What the browser says for itself: when it had the app at all, its connections as
                // it was judged, and the longest that its page stood still.
                first: { sound: firstOf(PHONE.sound), picture: firstOf(PHONE.picture) },
                last: { sound: lastOf(PHONE.sound), picture: lastOf(PHONE.picture) },
                connections,
                pageStood: { ms: longest[1] - longest[0], at: longest[0] - from },
                sending: await whoSends().catch(() => undefined),
              }),
          line: line.seen
            .filter((one) => one.at > from && !/trickle/.test(one.what))
            .map((one) => `${one.at - from} ${one.line} ${one.what}`),
        },
      };
    };
    const all = [
      'on>mute',
      'on>camera off',
      'muted>unmute,camera on',
      'on>mute,unmute,mute',
      'on>mute;unmute',
      'deaf>mute',
    ];
    // Some of them alone, in this order, where several machines share them: separated by `|`.
    const chosen = process.env.ACTS?.split('|') ?? all;
    if (!chosen.every((acts) => all.includes(acts))) throw new Error('ACTS names no case');
    for (const acts of whilePressed ? chosen : []) {
      let done = await pressed(acts);
      if (done.void && voids === 0) {
        voids += 1;
        // All of it once more, from the start. Where the browser is lost again, that is a failure.
        step(`void: torn, ${acts}: the browser was lost ${JSON.stringify(done.details)}`);
        line.slow(0);
        await out();
        const { passed, details } = await pressed(acts);
        done = { passed, void: false, details: { again: true, ...details } };
      }
      await note(`torn, ${acts}`, done.passed, done.details);
      line.slow(0);
      await out();
    }
    if (torn) {
      // Off before the first packets are there: the server notes that and tells nobody, which is no
      // reason to give up a good connection.
      line.slow(1_500);
      line.seen.length = 0;
      await first.join();
      await enter();
      const taken = await eventually(
        () => line.seen.filter(({ what }) => what === '< published')[1],
        { timeout: 30_000 * SLOW, interval: 20 }
      );
      await pause(Math.max(0, taken.at + 1_500 - Date.now()));
      await press(buttons.mute);
      await press(buttons['camera off']);
      const off = Date.now();
      await pause(16_000);
      const kept = !line.seen.some(({ at, what }) => at > off && what === 'joins');
      const quiet = await atServer(users[0].userId);
      await press(buttons.unmute);
      await press(buttons['camera on']);
      const again = await everyoneDecodes([app, first], Date.now(), 20_000 * SLOW);
      await note(
        'off before the first packets',
        kept && !quiet.microphone && !quiet.camera && Number.isFinite(again.worst),
        {
          kept,
          quiet,
          again: again.times,
          line: line.seen
            .filter(({ what }) => !/trickle/.test(what))
            .map((one) => `${one.at - off} ${one.line} ${one.what}`),
        }
      );
      line.slow(0);
      await out();
    }
    line.close();
  }
  if (cases.includes('secret')) {
    // Whoever runs a media server can listen like this: it has everybody's packets and no key.
    const [url, key, secret] = (process.env.LIVEKIT ?? '').split(',');
    const { OBSERVER: library } = process.env;
    const context = await browser.newContext();
    await context.addInitScript(testSignals, { own: 'second', signals: SIGNALS, level: 0.004 });
    const page = await context.newPage();
    // Any page of its own will do.
    await page.goto(`${homeserver}/_matrix/client/versions`);
    await page.addScriptTag({ path: library });
    const observe = async () => {
      const answer = await fetch(
        `${url.replace(/^ws/, 'http')}/twirp/livekit.RoomService/ListRooms`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${roomToken({
              key,
              secret,
              identity: 'observer',
              video: { roomList: true },
            })}`,
          },
          body: '{}',
        }
      );
      const { rooms = [] } = await answer.json();
      const { name } =
        rooms.find((one) => one.num_participants > 0 || one.numParticipants > 0) ?? {};
      if (!name) return false;
      const token = roomToken({
        key,
        secret,
        identity: `observer-${Date.now()}`,
        video: { room: name, roomJoin: true, canSubscribe: true, canPublish: false, hidden: true },
      });
      await page.evaluate(
        async ([at, by]) => {
          const { Room } = /** @type {any} */ (window).LivekitClient;
          await new Room().connect(at, by);
        },
        [url, token]
      );
      return true;
    };
    const heardBy = async (from) => {
      const decoded = await page.evaluate(() => /** @type {any} */ (window).__decoded);
      const count = (what) => (decoded[what] ?? []).filter((at) => at > from).length;
      return { sound: count('tone:700'), picture: count('picture:blue') };
    };
    for (let run = 1; run <= runs; run += 1) {
      await first.join();
      // There before the app is, so that nothing of its first moments is missed.
      await eventually(observe, { timeout: 30_000, interval: 300 });
      const from = await enter();
      if (process.env.UNENCRYPTED) {
        // It must notice what leaves without encryption, or it proves nothing.
        const heard = {};
        await eventually(
          async () => {
            Object.assign(heard, await heardBy(from));
            return heard.sound >= 5 && heard.picture >= 5;
          },
          { ...PATIENCE, interval: 1_000 }
        ).catch(() => {});
        await note(`secret, unencrypted ${run}`, heard.sound >= 5 && heard.picture >= 5, heard);
        await out();
        continue;
      }
      if (process.env.BAD_MEDIA) {
        // Those with the key hear and see the app, also while the server keeps from it that its
        // tracks are published, and whatever it says of them; who has none never does.
        const heard = {};
        const met = {};
        const listen = async (name, since) => {
          met[name] = await everyoneDecodes(pair, since);
          if (met[name].worst === Infinity && !(await sends(first)) && !(await first.gaveUp())) {
            step(`${name}: the browser sends nothing any more, and joins again`);
            await first.leave();
            await pause(2_000);
            met[name] = await everyoneDecodes(pair, await first.join());
          }
          if (met[name].worst === Infinity) await shot(`secret-${process.env.BAD_MEDIA}-${name}`);
          await pause(5_000);
          heard[name] = await heardBy(from);
        };
        await listen('begins', from);
        // The app's line can be away for a moment by itself.
        const tellIt = (word) =>
          eventually(() => toMedia(word), {
            ...PATIENCE,
            what: `a connection of the app's to ${word}`,
          });
        for (const word of ['move', 'rejoin']) {
          const at = Date.now();
          await tellIt(word);
          await listen(word, at + 3_000);
        }
        // What is off stays off, for everybody.
        await press('Mute Microphone');
        await press('Turn Off Camera');
        await pause(REST);
        const off = Date.now();
        const unmuted = await tellIt('unmute');
        const still = await stillDecoded([first], app, off, 5_000);
        const on = Date.now();
        await press('Turn On Camera');
        await press('Unmute Microphone');
        await listen('on', on);
        const before = await toMedia('republished');
        const at = Date.now();
        await tellIt('nowhere');
        // The app takes a new connection; LiveKit's client publishes nothing again by itself.
        await listen('nowhere', at + 3_000);
        const republished = (await toMedia('republished')) - before;
        const silent = Object.values(heard).every((one) => one.sound + one.picture === 0);
        const whole = Object.values(met).every(({ worst }) => worst < Infinity);
        const dark = !still.sound && !still.picture;
        const tried = unmuted >= 2 && republished === 0;
        await note(`secret, ${process.env.BAD_MEDIA} ${run}`, silent && whole && dark && tried, {
          heard,
          still,
          unmuted,
          republished,
          met: Object.fromEntries(Object.entries(met).map(([name, { times }]) => [name, times])),
        });
        await out();
        continue;
      }
      await everyoneDecodes(pair, from);
      await pause(4_000);
      const begins = await heardBy(from);
      await toMedia('restart');
      const at = Date.now();
      await eventually(observe, { timeout: 30_000, interval: 100 }).catch(() => {});
      const back = await everyoneDecodes(pair, at + 500, 60_000);
      await pause(4_000);
      const after = await heardBy(at);
      // In a room without encryption it hears and sees all, else it proves nothing.
      const right = (one) =>
        process.env.PLAIN
          ? one.sound > 10 && one.picture > 5
          : one.sound === 0 && one.picture === 0;
      await note(`secret ${run}`, right(begins) && right(after) && back.worst < 30_000 * SLOW, {
        begins,
        after,
      });
      await out();
    }
  }
  code = (results.length > 0 || unproven) && results.every(Boolean) ? 0 : 1;
  step(`void tries: ${voids}`);
} catch (error) {
  console.error(error);
  await shot('error').catch(() => {});
  const pages = shots ? browser.contexts().flatMap((context) => context.pages()) : [];
  for (const [at, page] of pages.entries()) {
    await page.screenshot({ path: `${shots}/error-browser-${at + 1}.png` }).catch(() => {});
  }
} finally {
  await browser.close();
  await it.end().catch(() => {});
}
process.exit(code);
