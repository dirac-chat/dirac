// A call of the iOS app with a browser as the second person, on an iPad at the cable or in a
// simulator: what is pressed in the app is pressed here, and what only a hand can do is asked for.
// Started by scripts/ios-calls-stand.mjs, which also gives the accounts: nobody's own ever.
//
//   IOS_UDID, IOS_BUNDLE    the device, and the app on it, whose page can be inspected and which has
//                           no account yet
//   IOS_DEVICE=1            it is a real one; else a simulator, where this does by itself what a hand
//                           does, and the app sends the test's signals
//   INSPECTOR               see support/iosInspector.mjs
//   APP_HOMESERVER          where the app reaches the homeserver, if not where this does
//   PARTS                   mutes: STARTS times (10) the app is started anew, joins, and is muted,
//                           unmuted and at once muted again; how long it still sent is told of each
//                           (support/firstMute.mjs). call: all else of a call, a step each
//   APART=1                 only in a simulator: as in a network that keeps its devices apart
//   AWAY                    how many seconds the screen is locked in the step `away` (300)
//   BUSY=1                  only in a simulator: the app is kept busy at each mute, which must be found
//   PEER, PEER_URL, SLOW    as ios.mjs
//
// It ends with 0 only if everything is right.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { device } from '../support/homeserver.mjs';
import { inspected } from '../support/iosInspector.mjs';
import { judgeStart, startInWords, UNHEARD } from '../support/firstMute.mjs';
import { looksIn, offTimes, offsIn } from '../support/offLog.mjs';
import { eventually } from '../support/webdriver.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { directWay } from './directWay.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const { IOS_UDID: udid, IOS_BUNDLE: bundle = 'chat.dirac.dev', SHOTS: shots } = process.env;
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const appHomeserver = process.env.APP_HOMESERVER ?? homeserver;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const real = process.env.IOS_DEVICE === '1';
const parts = (process.env.PARTS ?? 'mutes,call').split(',');
const starts = Number(process.env.STARTS ?? 10);
const away = Number(process.env.AWAY ?? 300) * 1_000;
const SLOW = Number(process.env.SLOW ?? 1);
const PATIENCE = { timeout: 60_000 * SLOW };
/** How long sound may go on after a press, in ms, and how late the app may look at a press. */
const LIMIT = 200;
/** What a hand may take, with the way to the telephone. */
const HAND = { timeout: real ? 600_000 : 60_000 * SLOW, interval: 2_000 };
if (!udid || !homeserver || accounts.length < 2) {
  console.error('own-call/iosDay: IOS_UDID and what scripts/ios-calls-stand.mjs gives are needed');
  process.exit(1);
}

const run = promisify(execFile);
const pause = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const began = Date.now();
const say = (what) =>
  console.log(`${((Date.now() - began) / 1000).toFixed(0).padStart(5)} s  ${what}`);

// The app, by the tools of Xcode alone.
const scratch = mkdtempSync(join(tmpdir(), 'ios-day-'));
const simctl = (...args) =>
  run('xcrun', ['simctl', ...args], {
    env: { ...process.env, SIMCTL_CHILD_DIRAC_CALL_SIGNALS: '1' },
  });
const devicectl = (...args) => run('xcrun', ['devicectl', ...args, '--quiet'], { timeout: 60_000 });
const launch = (app, anew = false) =>
  real
    ? devicectl(
        'device',
        'process',
        'launch',
        '--device',
        udid,
        ...(anew ? ['--terminate-existing'] : []),
        app
      )
    : simctl('launch', ...(anew ? ['--terminate-running-process'] : []), udid, app);
let logFile;
const appLog = async () => {
  if (real) {
    logFile = join(scratch, 'dirac.log');
    await devicectl(
      ...['device', 'copy', 'from', '--device', udid, '--domain-type', 'appDataContainer'],
      ...[
        '--domain-identifier',
        bundle,
        '--source',
        'Library/Caches/dirac.log',
        '--destination',
        logFile,
      ]
    );
  } else {
    logFile ??= join(
      (await simctl('get_app_container', udid, bundle, 'data')).stdout.trim(),
      'Library/Caches/dirac.log'
    );
  }
  return readFileSync(logFile, 'utf8');
};
/** Its lines since `from`, by the device's clock: it goes on in the same file after a start. */
const logSince = async (from) =>
  (await appLog())
    .split('\n')
    .filter((line) => Date.parse(line.slice(0, 27).replace(/(\.\d{3})\d*Z$/, '$1Z')) >= from)
    .join('\n');

/** @type {Awaited<ReturnType<typeof inspected>> | undefined} */
let page;
/** @type {(script: string, ...args: unknown[]) => Promise<any>} */
const js = (script, ...args) => {
  if (!page) throw new Error('the app was not started');
  return page.js(script, ...args);
};
// What may lie over everything, answered as it comes.
const QUESTIONS = `window.__answering ??= setInterval(() => {
    const off = document.body.innerText.includes('Show link previews here?') &&
      [...document.querySelectorAll('button')].find((b) => b.innerText.trim() === 'Keep off');
    (document.querySelector('[data-testid="verify-later"]') || off)?.click();
  }, 250);
  return true;`;
/** Starts the app anew and takes hold of its page. */
const start = async () => {
  await page?.close();
  await launch(bundle, true);
  // The inspector calls an app by its identifier, or by its process alone.
  const isOurs = (name) => name === bundle || /^process-Dirac Dev$/.test(name ?? '');
  page = await inspected({ udid, device: real, isOurs });
  await js(QUESTIONS);
};
const waitFor = (css, what = css) =>
  eventually(() => js('return !!document.querySelector(arguments[0])', css), { ...PATIENCE, what });
const FIND = `const named = (name) => [...document.querySelectorAll('button')].find((b) =>
  b.getBoundingClientRect().width > 0 && !b.disabled &&
  (b.getAttribute('aria-label') ?? b.innerText.trim()) === name);`;
/** Presses a button of the page by its name; when, by the device's clock. */
const press = (name) =>
  eventually(
    () =>
      js(
        `${FIND} const one = named(arguments[0]); if (!one) return 0; const at = Date.now(); one.click(); return at;`,
        name
      ),
    { ...PATIENCE, what: `the button ${name}` }
  );
const clock = () => js('return Date.now()');
/** By how much its clock is before this one's, which is asked while its page runs. */
let ahead = 0;
const setClock = async () => {
  const from = Date.now();
  const there = await clock();
  ahead = there - (from + Date.now()) / 2;
};
/** The same where the page may stand still, off the screen. */
const now = () => Math.floor(Date.now() + ahead) - 50;

const signIn = async ({ user, password }, userId) => {
  // What an app kept in the system's keychain can outlive it: no older login may be found here.
  await eventually(() => js("return window.location.hash.startsWith('#/login')"), {
    ...PATIENCE,
    what: 'THE APP TO BE SIGNED OUT, as one that was just installed has to be',
  });
  await waitFor('input, button', 'the first login page');
  await js(
    'window.localStorage.setItem(arguments[0], arguments[1])',
    `callPreferences${userId}`,
    JSON.stringify({ microphone: true, video: true, sound: true })
  );
  await js('window.location.hash = arguments[0]', `#/login/${encodeURIComponent(appHomeserver)}/`);
  await eventually(
    () =>
      js(
        `return !!document.querySelector('input[name="usernameInput"]') &&
           [...document.querySelectorAll('input')].some((i) => i.value === arguments[0]) &&
           !document.querySelector('[aria-label="Looking for homeserver"]');`,
        appHomeserver
      ),
    { ...PATIENCE, what: "the homeserver's login form" }
  );
  await eventually(
    () =>
      js(
        `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
         const form = document.querySelector('input[name="passwordInput"]')?.closest('form');
         if (!form) return true;
         const button = form.querySelector('button[type="submit"]');
         if (button.disabled) return false;
         [['usernameInput', arguments[0]], ['passwordInput', arguments[1]]].forEach(([name, text]) => {
           const input = form.querySelector('input[name="' + name + '"]');
           set.call(input, text);
           input.dispatchEvent(new Event('input', { bubbles: true }));
         });
         button.click();
         return false;`,
        user,
        password
      ),
    { ...PATIENCE, interval: 3_000, what: 'the app to be signed in' }
  );
};

const results = [];
const verdict = (name, right, told) => {
  results.push({ name, right });
  console.log(`${right ? 'pass' : 'FAIL'}  ${name}: ${told}`);
};

let browser;
try {
  const users = await Promise.all(accounts.slice(0, 2).map((each) => device(homeserver, each)));
  // In a direct chat Element leaves the call as soon as the other one does: there only the ring is.
  const room = await callRoom(users[0], [users[1]]);
  const chat = await callRoom(users[0], [users[1]], { direct: true });
  await start();
  await signIn(accounts[0], users[0].userId);
  await waitFor(`[data-room-id="${room}"]`, 'the room in the list');
  say('the app is signed in to a throwaway account');
  const made = await peerMaker(chromium);
  browser = made.browser;
  // Before anything else: in a guest's network, as in hotels, each device reaches the internet and none
  // the other. Then everybody would be in the call, and nobody heard.
  await directWay({
    browser,
    js,
    address: process.env.PEER_URL,
    apart: !real && process.env.APART === '1',
    patience: real ? 120_000 : 20_000,
    say: (what) => console.log(`\n>>>>>  ${what}\n`),
  });
  say('the device and this Mac reach each other directly');
  const first = await made.makePeer('first', accounts[1], users[1].userId);
  await first.open(room);
  const toRoom = async () => {
    await js('window.location.hash = arguments[0]', `#/home/${encodeURIComponent(room)}/`);
    await waitFor('[data-testid="room-call"]');
  };
  const inCall = () => js(`return !!document.querySelector('[data-testid="call-stage"]')`);
  /** Into the call, until its sound runs; since when. */
  const enter = async (patience = PATIENCE) => {
    await toRoom();
    const from = await clock();
    await eventually(
      async () => {
        if (await inCall()) return true;
        await js(`document.querySelector('[data-testid="room-call"]')?.click()`);
        return false;
      },
      { ...PATIENCE, interval: 1_500, what: 'the call in the app' }
    );
    await eventually(
      async () => {
        const log = await logSince(from);
        return log.includes("the call's sound runs") && log.includes('microphone published');
      },
      { ...patience, interval: 1_000, what: "the call's sound to run" }
    );
    return from;
  };
  const leave = async () => {
    if (await inCall()) await press('End');
    await eventually(async () => !(await inCall()), { ...PATIENCE, what: 'the call to be gone' });
  };
  /** Has the second person be in the call and send, which a browser on a slow Mac may not at once. */
  const joinFirst = async (times = 3) => {
    if (await first.gaveUp()) await first.join();
    const sends = async () => (await first.outgoing()).some((one) => one.sends.length > 0);
    const there = await eventually(sends, { timeout: 20_000 * SLOW, interval: 500 }).catch(
      () => false
    );
    if (there) return;
    if (times === 1) throw new Error('the second person does not get into the call');
    if (!(await first.gaveUp())) await first.leave();
    await pause(2_000);
    await joinFirst(times - 1);
  };
  const leaveFirst = async () => {
    if (!(await first.gaveUp())) await first.leave();
  };
  /** How much sound, and how many pictures, the second person got of the app by now. */
  const got = async () => {
    const [sounds, pictures] = await Promise.all([first.sounds(), first.incoming()]);
    const sum = (all, what) => all.reduce((whole, one) => whole + (one[what] ?? 0), 0);
    return {
      energy: sum(sounds, 'energy'),
      packets: sum(sounds, 'packets'),
      frames: sum(pictures, 'decoded'),
    };
  };
  /** The same over `ms` from now: what is silent adds nothing, what is off draws nothing. */
  const comes = async (ms) => {
    const before = await got();
    await pause(ms);
    const after = await got();
    return {
      sound: after.energy - before.energy > 1e-9,
      picture: after.frames > before.frames,
    };
  };
  const reaches = (what, wanted = true) =>
    eventually(async () => (await comes(1_000))[what] === wanted, {
      timeout: 30_000 * SLOW,
      interval: 200,
    }).catch(() => false);

  /**
   * What turned the microphone off since `from`, each with its press, and how late the app looked.
   *
   * @type {(from: number, presses: number[]) => Promise<{ device: string, afterWord?: number,
   *   afterPress?: number, late?: number }[]>}
   */
  const offs = async (from, presses) => {
    const log = await logSince(from);
    const all = offsIn(log).filter((one) => one.device === 'microphone');
    const looks = looksIn(log);
    return offTimes(
      all,
      presses.map((at) => ({ device: 'microphone', at }))
    )
      .slice(0, all.length)
      .map((one, i) => ({ ...one, late: looks.find(({ at }) => at === all[i].at)?.late }));
  };
  // Presses Mute, and as soon as the app has looked at that, Unmute and at once Mute. It looks a second
  // after the word and may be LIMIT late: unmuted before, it would write no line though all is right.
  // All in the page, so that the way there counts for nothing. Keeps when each was pressed and when the
  // page showed it.
  const MUTE = `${FIND}
    const all = (window.__mutes = []);
    const mute = (on) => {
      const one = { at: Date.now(), on };
      named('Mute Microphone').click();
      const look = () => {
        if (named('Unmute Microphone')) one.shown = Date.now();
        else if (Date.now() - one.at < 10000) requestAnimationFrame(look);
      };
      look();
      all.push(one);
    };
    mute();
    const unmute = () => {
      const off = named('Unmute Microphone');
      if (!off) return requestAnimationFrame(unmute);
      const on = Date.now();
      off.click();
      const turn = () => (named('Mute Microphone') ? mute(on) : requestAnimationFrame(turn));
      return turn();
    };
    setTimeout(unmute, 1200);
    return true;`;

  if (real) {
    // The app asks the first time it needs them.
    console.log(
      '\n>>>>>  PLEASE: the iPad asks for the microphone and the camera: Allow, both times\n'
    );
  }
  await joinFirst();
  await enter(real ? HAND : PATIENCE);
  say('the app is in a call with the second person');
  // That somebody hears nothing says something only where there is something to hear.
  if (real) {
    console.log(
      '\n>>>>>  PLEASE: a radio, or somebody talking, beside the iPad, from now on to the end\n'
    );
    await eventually(async () => (await comes(1_500)).sound, {
      ...HAND,
      what: 'the second person to hear the app',
    });
  }
  await leave();
  if (parts.includes('mutes')) {
    say(`${starts} starts of the app, and a first mute and a second in each`);
    if (real) say('how long the app stood still between two presses is not measured on a device');
    const good = [];
    const wrong = [];
    let voids = 0;
    while (good.length + wrong.length < starts) {
      const nth = good.length + wrong.length + 1;
      const keep = async () => {
        const log = await appLog().catch(() => '');
        if (shots) writeFileSync(join(shots, `app-first-${nth}-${voids}.log`), log);
      };
      const nothing = async (why) => {
        voids += 1;
        console.log(` void  start ${nth}, done again: ${why}`);
        await keep();
        if (voids < 5) return;
        verdict('ten first mutes', false, `only ${nth - 1} of ${starts} starts count: no verdict`);
        throw new Error('five starts were void: nothing more is tried');
      };
      // Before the press a start may fail for many reasons that say nothing of a mute.
      let from;
      try {
        await joinFirst();
        await start();
        await waitFor(`[data-room-id="${room}"]`, 'the room in the list');
        await enter();
        await eventually(() => js(`${FIND} return !!named('Mute Microphone')`), PATIENCE);
        if (!(await reaches('sound')))
          throw new Error('the second person did not hear the app before');
        if (process.env.BUSY && !real)
          await simctl('spawn', udid, 'notifyutil', '-p', 'chat.dirac.test.busy');
        from = await clock();
      } catch (error) {
        await nothing(error.message);
        continue;
      }
      // From here on what is not known is a finding, unless the cable or the second person was lost.
      const trouble = [];
      let presses = [];
      let still;
      try {
        await js(MUTE);
        await eventually(
          async () => {
            presses = await js('return window.__mutes;');
            return presses.length === 2;
          },
          { timeout: 20_000, interval: 100 }
        );
      } catch (error) {
        trouble.push(`the page: ${error.message}`);
      }
      await pause(1_000);
      // The only witness that is not the app itself, so at once.
      still = (await comes(1_500).catch(() => undefined))?.sound;
      const judge = async () =>
        judgeStart({
          log: await logSince(from),
          presses,
          still,
          limit: LIMIT,
          shownBy: 1_000 * SLOW,
        });
      let told = await judge().catch((error) => ({
        over: [],
        missing: [`the log: ${error.message}`],
        rows: [],
        last: undefined,
      }));
      // The app writes a second after each: later, if it is late, which is to be found.
      for (let i = 0; i < 10 && told.missing.length > 0 && presses.length > 0; i += 1) {
        await pause(1_000);
        told = await judge().catch(() => told);
      }
      if (presses.length > 0) presses = await js('return window.__mutes;').catch(() => presses);
      told = await judge().catch(() => told);
      const unknown = [...trouble, ...told.missing];
      // Who was lost excuses only what they could have told.
      const gone = [
        !page?.connected() && 'the inspector was lost',
        unknown.every((one) => one === UNHEARD) &&
          (await first.gaveUp().catch(() => true)) &&
          'the second person was lost',
      ].filter(Boolean);
      if (told.over.length === 0 && gone.length > 0) {
        await nothing(gone.join(', '));
        continue;
      }
      const right = told.over.length === 0 && unknown.length === 0;
      (right ? good : wrong).push(told.last);
      console.log(
        `${right ? '   ok' : 'WRONG'}  start ${nth}: ${[
          startInWords(told.rows),
          ...told.over,
          ...unknown,
        ].join('; ')}`
      );
      await keep();
      await leave().catch(() => {});
    }
    const lasts = [...good, ...wrong].filter((one) => one !== undefined);
    verdict(
      'ten first mutes',
      good.length === starts,
      `the slowest ${
        lasts.length > 0 ? Math.max(...lasts) : 'unknown'
      } ms from the press to the last voice, limit ${LIMIT}; ${wrong.length} wrong; ${voids} void`
    );
    if (wrong.length > 0)
      throw new Error('A FINDING: the logs go to the reader, and the rest does not take place');
  }

  if (parts.includes('call')) {
    /**
     * What only a hand can do: asked for, and waited for until `seen`. In a simulator `itself` does it.
     *
     * @param {string} what
     * @param {() => Promise<unknown>} itself
     * @param {() => Promise<unknown>} seen
     */
    const hand = async (what, itself, seen) => {
      console.log(`\n>>>>>  ${real ? 'PLEASE' : 'by itself'}: ${what}\n`);
      if (!real) await itself();
      await eventually(seen, { ...HAND, what });
      say('seen');
    };
    const outside = (what) => simctl('spawn', udid, 'notifyutil', '-p', `chat.dirac.test.${what}`);
    const settings = () => launch('com.apple.Preferences');
    const HELD = real
      ? /asked=Hold\(true\)|the system takes the call's sound/
      : /the test asks from outside: hold, true/;
    const onScreen = () => js('return document.visibilityState === "visible"');
    const heard = (wanted) => async () => (await comes(1_500)).sound === wanted;
    const logged = (from, what) => async () => (await logSince(from)).includes(what);
    let broken = false;
    const step = async (name, act) => {
      say(name);
      const wrong = [];
      const check = (right, what) => !right && wrong.push(what);
      try {
        if (broken) {
          // After one that failed the next begins in a call again, on the screen.
          await hand('unlock it and open Dirac Calls', () => launch(bundle), onScreen);
          await leave();
          await joinFirst();
          await enter();
          broken = false;
        }
        await act(check);
      } catch (error) {
        wrong.push(error.message);
        broken = true;
      }
      verdict(name, wrong.length === 0, wrong.length === 0 ? 'right' : wrong.join('; '));
      if (shots)
        writeFileSync(
          join(shots, `app-${name.replace(/\W+/g, '-')}.log`),
          await appLog().catch(() => '')
        );
    };
    await start();
    await waitFor(`[data-room-id="${room}"]`, 'the room in the list');
    await toRoom();
    await setClock();

    await step('a call with sound and picture', async (check) => {
      await joinFirst();
      const from = await enter();
      check(await reaches('sound'), 'the second person does not hear the app');
      check(await reaches('picture'), 'the second person does not see the app');
      const log = await logSince(from);
      check(log.includes('own sound encryption: ok'), 'own sound encryption is not ok');
      check(log.includes('own picture encryption: ok'), 'own picture encryption is not ok');
      check(
        await eventually(logged(from, 'picture of somebody: ok'), PATIENCE).catch(() => false),
        'the app does not read the picture of the second person'
      );
      check(
        (await logSince(from)).includes('sound of somebody: ok'),
        'the app does not read the sound of the second person'
      );
    });
    await step('mute and unmute, camera off and on', async (check) => {
      const at = await press('Mute Microphone');
      await pause(2_000);
      check(!(await comes(8_000)).sound, 'HEARD WHILE MUTED');
      const [off] = await offs(at, [at]);
      check(off?.afterPress < LIMIT, `the last sound: ${off?.afterPress ?? 'not in the log'}`);
      await press('Unmute Microphone');
      check(await reaches('sound'), 'not heard after the unmute');
      await press('Turn Off Camera');
      await pause(2_000);
      check(!(await comes(3_000)).picture, 'SEEN WITH THE CAMERA OFF');
      await press('Turn On Camera');
      check(await reaches('picture'), 'not seen with the camera on again');
    });
    await step('locked while muted', async (check) => {
      await press('Mute Microphone');
      await pause(1_500);
      const from = now();
      await hand(
        'lock the iPad and wake its screen: it shows the call, as muted',
        settings,
        logged(from, 'a call goes on off the screen')
      );
      check(!(await comes(8_000)).sound, 'HEARD WHILE MUTED');
      await hand('unlock it and open Dirac Calls', () => launch(bundle), onScreen);
      check(await inCall(), 'the call is gone');
      await press('Unmute Microphone');
      check(await reaches('sound'), 'not heard afterwards');
    });
    await step("the system's own call screen", async (check) => {
      const from = now();
      await hand(
        'lock it again, and press Mute on the call screen',
        async () => {
          await settings();
          await outside('mute');
        },
        async () => (await offs(from, [])).length > 0 && heard(false)()
      );
      check(!(await comes(8_000)).sound, 'HEARD WHILE MUTED');
      const [off] = offsIn(await logSince(from)).filter((one) => one.device === 'microphone');
      check(
        off?.afterWord < LIMIT,
        `the last sound: ${off?.afterWord ?? 'not in the log'} ms after the word`
      );
      await hand('press Mute there again, so that it is off', () => outside('unmute'), heard(true));
    });
    await step('a telephone call meanwhile', async (check) => {
      const from = now();
      await hand(
        'from the other telephone call this iPad by FaceTime, take the call, and stay in it for a minute',
        () => outside('hold'),
        // Nothing heard may also be a quiet room: the system has to have said so.
        async () => HELD.test(await logSince(from)) && heard(false)()
      );
      check(!(await comes(real ? 40_000 : 8_000)).sound, 'HEARD DURING THE OTHER CALL');
      await hand('end the FaceTime call', () => outside('resume'), heard(true));
      const log = await logSince(from);
      say(
        `iOS suspended the app in it: ${
          log.includes('iOS suspended the app in a call') ? 'YES' : 'no'
        }; time iOS gave is up: ${
          log.includes('the time iOS gave is up') ? 'YES' : 'no'
        }; time for a renewal: ${log.match(/name="renewal" seconds=\S+/)?.[0] ?? 'none asked for'}`
      );
    });
    await step('ended on the call screen', async (check) => {
      const from = now();
      await hand(
        'press the red button on the call screen',
        () => outside('end'),
        logged(from, 'the app is ready to be suspended')
      );
      check(!(await comes(3_000)).picture, 'still seen');
      await hand('unlock it and open Dirac Calls', () => launch(bundle), onScreen);
      check(
        await eventually(async () => !(await inCall()), PATIENCE).catch(() => false),
        'the app still shows the call'
      );
    });
    await step('alone and locked, and the other one comes back', async (check) => {
      await joinFirst();
      await enter();
      check(await reaches('sound'), 'not heard');
      await press('Mute Microphone');
      await leaveFirst();
      const from = now();
      await hand(
        `lock the iPad, and leave it alone for ${away / 1_000} seconds`,
        settings,
        logged(from, 'a call goes on off the screen')
      );
      await pause(away);
      await joinFirst();
      await pause(5_000);
      check(!(await comes(3_000)).sound, 'HEARD WHILE MUTED');
      await hand(
        'wake the screen, and press Mute on the call screen so that it is off',
        () => outside('unmute'),
        heard(true)
      );
      await hand('unlock it and open Dirac Calls', () => launch(bundle), onScreen);
      check(await reaches('picture'), 'not seen');
      await leave();
      await leaveFirst();
    });
    await step('the second person calls', async (check) => {
      await leave();
      await leaveFirst();
      await first.open(chat, 'direct');
      await first.join();
      await waitFor('[role="alertdialog"][aria-label^="Call from "]', 'the ring in the app');
      await js(`[...document.querySelectorAll('[role="alertdialog"][aria-label^="Call from "] button')]
        .find((b) => (b.getAttribute('aria-label') ?? b.innerText.trim()) === 'Video').click()`);
      await eventually(inCall, { ...PATIENCE, what: 'the answered call in the app' });
      check(await reaches('sound'), 'not heard');
      check(await reaches('picture'), 'not seen');
      await leave();
    });
  }
} catch (error) {
  results.push({ name: 'all', right: false });
  console.log(`FAIL  ${error.message}`);
  if (shots) writeFileSync(join(shots, 'app-last.log'), await appLog().catch(() => ''));
} finally {
  await page?.close();
  await browser?.close();
}
const wrong = results.filter(({ right }) => !right);
const right = results.length > 0 && wrong.length === 0;
console.log(
  `\nVERDICT: ${right ? 'all right' : `NOT RIGHT: ${wrong.map(({ name }) => name).join(', ')}`}`
);
process.exit(right ? 0 : 1);
