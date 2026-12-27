// The call experiment: does the phone, on Dirac's own code and LiveKit's
// library, hold an encrypted call with somebody on Element Call? The others
// are Dirac's present web client (PEER=dirac) or an unmodified Element Web
// (PEER=element), each in a browser profile of its own. What counts is what
// each side decodes (`signals.mjs`), never what a client says of itself.
//
//   DIRAC_TEST_HOMESERVER   as the phone and the browsers reach it
//   DIRAC_TEST_ACCOUNTS     three: the phone's, and two for the browsers
//   ANDROID_SERIAL          the phone, with the test app installed
//   PEER, PEER_URL          who the others are, and where the client is
//   CASES                   join, again, screen, cut, kill (default: these), far, hold,
//                           slow, late, torn, lens, tcp
//   RUNS                    how often `join` and `again` run (default 10),
//   MOBILE_RUNS             and the others (default 3)
//   SCREEN_MINUTES          how long the screen is off (default 10)
//   CUT_SECONDS             how long the network is cut (default 20)
//   SLOW_MS                 how long each packet is held back in `slow` (default 1500)
//   SIGNAL_PORT             the port of the media server's signalling, for `late` and `torn`
//   CUT_HOSTS, CUT_PORTS    addresses of the media server, and ports of this machine
//                           beside the homeserver's, cut with the rest
//   PLAIN=1                 in a room that is not encrypted
//   FAR_HOMESERVER          another homeserver, federated with the first, with a media
//   FAR_ACCOUNT             server of its own, and an account there (for the case `far`)
//   SHOTS                   a folder for pictures of a failure

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { device, eventually } from '../support/homeserver.mjs';
import { rawSignIn } from '../support/rawLink.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { PACKAGE, Phone } from './phone.mjs';
import { SIGNALS } from './signals.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const serial = process.env.ANDROID_SERIAL;
const peerKind = process.env.PEER ?? 'dirac';
const cases = (process.env.CASES ?? 'join,again,screen,cut,kill').split(',');
const runs = Number(process.env.RUNS ?? 10);
const mobileRuns = Number(process.env.MOBILE_RUNS ?? 3);
const minutes = Number(process.env.SCREEN_MINUTES ?? 10);
const cutSeconds = Number(process.env.CUT_SECONDS ?? 20);
const slowMs = Number(process.env.SLOW_MS ?? 1_500);
const cutHosts = (process.env.CUT_HOSTS ?? '').split(',').filter(Boolean);
const shots = process.env.SHOTS;
if (!homeserver || accounts.length < 3 || !serial) {
  console.error(
    'own-call: DIRAC_TEST_HOMESERVER, three DIRAC_TEST_ACCOUNTS and ANDROID_SERIAL are needed'
  );
  process.exit(1);
}
const LIMIT = 5_000;
const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const phone = new Phone(serial);
const { browser, makePeer } = await peerMaker(chromium);

/** A participant as the checks see it: its signal, and what it decoded. */
const phoneSide = { name: 'phone', decoded: async () => phone.decoded };

/** When `by` first decoded `of` after `from`: its sound, and its picture. */
const firstAfter = async (by, of, from) => {
  const decoded = await by.decoded();
  const { tone, color } = SIGNALS[of.name];
  const first = (what) => (decoded[what] ?? []).find((at) => at > from);
  return { sound: first(`tone:${tone}`), picture: first(`picture:${color}`) };
};

/**
 * Waits until each of `sides` decoded every other after `from`, `timeout` at
 * most, and says in milliseconds when the last did, per direction.
 */
const everyoneDecodes = async (sides, from, timeout = 30_000) => {
  const pairs = sides.flatMap((by) => sides.filter((of) => of !== by).map((of) => [by, of]));
  const times = {};
  await eventually(
    async () => {
      await Promise.all(
        pairs.map(async ([by, of]) => {
          const { sound, picture } = await firstAfter(by, of, from);
          times[`${by.name}<${of.name}`] = {
            sound: sound && sound - from,
            picture: picture && picture - from,
          };
        })
      );
      return Object.values(times).every(({ sound, picture }) => sound && picture);
    },
    { timeout, every: 200 }
  ).catch(() => {});
  const all = Object.values(times).flatMap(({ sound, picture }) => [sound, picture]);
  const worst = all.every(Boolean) ? Math.max(...all) : Infinity;
  return { worst, times };
};
/** The longest time in ms between two of `times` from `from` to `to`. */
const longestGap = (times, from, to) =>
  [...times.filter((at) => at > from && at < to), to].reduce(
    ({ last, most }, at) => ({ last: at, most: Math.max(most, at - last) }),
    { last: from, most: 0 }
  ).most;
/**
 * Whether each of `sides` goes on decoding every other for 8 s from now, by
 * direction with what it lacked for 2 s or more: `{ on, lacked }`.
 */
const everyoneGoesOn = async (sides) => {
  const from = Date.now();
  await pause(8_000);
  const lacked = {};
  await Promise.all(
    sides.map(async (by) => {
      const decoded = await by.decoded();
      sides
        .filter((of) => of !== by)
        .forEach((of) => {
          const { tone, color } = SIGNALS[of.name];
          [`tone:${tone}`, `picture:${color}`].forEach((what) => {
            const gap = longestGap(decoded[what] ?? [], from, from + 7_500);
            if (gap >= 2_000) lacked[`${by.name}<${of.name} ${what}`] = gap;
          });
        });
    })
  );
  return { on: Object.keys(lacked).length === 0, lacked };
};

const results = [];
const peers = [];
const note = (name, passed, details) => {
  results.push({ name, passed });
  console.log(`${passed ? 'pass' : 'FAIL'} ${name} ${JSON.stringify(details)}`);
};
const failed = async (name, of) => {
  if (!shots) return;
  await Promise.all(
    of.map((peer) =>
      peer.page.screenshot({ path: `${shots}/${name}-${peer.name}.png` }).catch(() => {})
    )
  );
  // The app's own lines only: the last call's, for what its codecs said.
  const pid = phone.shell(`pidof ${PACKAGE} || true`).split(' ')[0];
  if (pid)
    writeFileSync(
      `${shots}/${name}-phone.log`,
      phone.adb('logcat', '-d', '-v', 'time', `--pid=${pid}`)
    );
  // Never of a real phone, whose screen can show what is its owner's.
  if (!serial.startsWith('emulator-')) return;
  phone.shell('screencap -p /sdcard/own-call.png');
  phone.adb('pull', '/sdcard/own-call.png', `${shots}/${name}-phone.png`);
};

try {
  const people = await Promise.all(
    accounts.slice(0, 3).map((account) => device(homeserver, account))
  );
  const [ann, ben, cleo] = people;
  const far = cases.includes('far')
    ? await device(process.env.FAR_HOMESERVER, JSON.parse(process.env.FAR_ACCOUNT))
    : undefined;
  const room = await callRoom(ann, far ? [ben, cleo, far] : [ben, cleo], {
    plain: process.env.PLAIN === '1',
  });
  const inCall = async (who) =>
    (await ann.get(`/rooms/${encodeURIComponent(room)}/state`)).some(
      (each) =>
        each.type === MEMBER &&
        each.state_key.startsWith(`_${who.userId}_`) &&
        Object.keys(each.content ?? {}).length > 0
    );
  const out = (who) => eventually(async () => !(await inCall(who)), PATIENCE);

  phone.allow();
  /** The app started, signed in, and with the room in its lists. */
  const openApp = async (signIn) => {
    phone.shell('input keyevent KEYCODE_WAKEUP');
    phone.shell('wm dismiss-keyguard');
    const page = await phone.openApp();
    if (signIn) await rawSignIn(page, homeserver, accounts[0]);
    await pause(10_000);
  };
  phone.shell(`pm clear ${PACKAGE}`);
  phone.allow();
  await openApp(true);
  const first = await makePeer('first', accounts[1], ben.userId);
  const second = await makePeer('second', accounts[2], cleo.userId);
  peers.push(first, second);
  await first.open(room);
  await second.open(room);
  await pause(3_000);

  const phoneJoins = () => phone.join(ann.userId, room);
  const phoneLeaves = async () => {
    phone.leave();
    await out(ann);
    await pause(1_500);
  };

  if (cases.includes('join')) {
    for (let run = 1; run <= runs; run += 1) {
      // In turn one is there first and the other comes.
      const phoneFirst = run % 2 === 0;
      let from;
      if (phoneFirst) {
        phoneJoins();
        await eventually(() => inCall(ann), PATIENCE);
        await pause(3_000);
        from = await first.join();
      } else {
        await first.join();
        await eventually(() => inCall(ben), PATIENCE);
        await pause(3_000);
        from = phoneJoins();
      }
      const { worst, times } = await everyoneDecodes([phoneSide, first], from);
      const { on: goesOn, lacked } = await everyoneGoesOn([phoneSide, first]);
      const on = worst <= LIMIT && goesOn;
      note(`join ${run}`, on, { comes: phoneFirst ? peerKind : 'phone', worst, lacked, times });
      if (!on) await failed(`join-${run}`, [first]);
      await first.leave();
      await phoneLeaves();
      await out(ben);
    }
  }

  if (cases.includes('again')) {
    for (let run = 1; run <= runs; run += 1) {
      phoneJoins();
      await first.join();
      await everyoneDecodes([phoneSide, first], Date.now());
      // Long enough that the phone's key is no longer new.
      await pause(12_000);
      await first.leave();
      await out(ben);
      await pause(3_000);
      const back = await everyoneDecodes([phoneSide, first], await first.join());
      await pause(4_000);
      const third = await everyoneDecodes([phoneSide, first, second], await second.join());
      const { on: goesOn, lacked } = await everyoneGoesOn([phoneSide, first, second]);
      const on = back.worst <= LIMIT && third.worst <= LIMIT && goesOn;
      note(`again ${run}`, on, {
        back: back.worst,
        third: third.worst,
        lacked,
        times: [back.times, third.times],
      });
      if (!on) await failed(`again-${run}`, [first, second]);
      await second.leave();
      await first.leave();
      await phoneLeaves();
      await out(cleo);
    }
  }

  /** The longest time `by` heard nothing of `of` between two moments. */
  const longestSilence = async (by, of, from, to) =>
    longestGap((await by.decoded())[`tone:${SIGNALS[of.name].tone}`] ?? [], from, to);
  const inTwo = async () => {
    phoneJoins();
    await first.join();
    const { worst } = await everyoneDecodes([phoneSide, first], Date.now());
    assert.ok(worst < 30_000, 'the call did not come about');
    await pause(5_000);
  };
  const end = async () => {
    await first.leave();
    await phoneLeaves();
    await out(ben);
  };

  if (cases.includes('screen')) {
    for (let run = 1; run <= mobileRuns; run += 1) {
      await inTwo();
      const from = Date.now();
      // As off its charger, which it may be on for adb.
      phone.shell('dumpsys battery unplug');
      phone.shell('input keyevent KEYCODE_SLEEP');
      await pause(minutes * 60_000);
      const to = Date.now();
      const awake = phone.shell('dumpsys power | grep -m1 mWakefulness=');
      phone.shell('dumpsys battery reset');
      phone.shell('input keyevent KEYCODE_WAKEUP');
      phone.shell('wm dismiss-keyguard');
      const peerHears = await longestSilence(first, phoneSide, from, to);
      const phoneHears = Math.max(
        await longestSilence(phoneSide, first, from, to),
        ...phone.gaps.filter(({ at }) => at >= from && at <= to).map(({ gap }) => gap)
      );
      note(
        `screen ${run}`,
        Math.max(peerHears, phoneHears) <= 1_000 && /Asleep|Dozing/.test(awake),
        {
          minutes,
          peerHears,
          phoneHears,
          awake,
        }
      );
      await end();
    }
  }

  if (cases.includes('far')) {
    // Three people at two homeservers, so at two media servers.
    const beyond = await makePeer('second', JSON.parse(process.env.FAR_ACCOUNT), far.userId, {
      at: process.env.FAR_HOMESERVER,
    });
    peers.push(beyond);
    await beyond.open(room);
    for (let run = 1; run <= runs; run += 1) {
      // In turn whoever is far comes last, or is there first.
      const farFirst = run % 2 === 0;
      const order = farFirst ? [beyond, first] : [first, beyond];
      await order[0].join();
      const joined = phoneJoins();
      await everyoneDecodes([phoneSide, order[0]], Date.now() - 1_000);
      const from = await order[1].join();
      const { worst, times } = await everyoneDecodes([phoneSide, first, beyond], from);
      const { on: goesOn, lacked } = await everyoneGoesOn([phoneSide, first, beyond]);
      // Somebody goes, and the phone's next key has to reach whoever stays,
      // also when the far media server calls the phone by another name.
      await first.leave();
      const { on: keyGoesOn, lacked: lackedThen } = await everyoneGoesOn([phoneSide, beyond]);
      const names = new Set(
        phone.steps
          .filter(({ at, what }) => at >= joined && /^media \d+ connected as /.test(what))
          .map(({ what }) => what.replace(/^media \d+ connected as /, ''))
      );
      const on = worst <= LIMIT && goesOn && keyGoesOn;
      note(`far ${run}`, on, {
        comes: farFirst ? 'near' : 'far',
        names: names.size,
        worst,
        lacked,
        lackedThen,
        times,
      });
      if (!on) await failed(`far-${run}`, [first, beyond]);
      await beyond.leave();
      await phoneLeaves();
      await out(ben);
      await pause(3_000);
    }
  }

  if (cases.includes('hold')) {
    // As a phone call holds the call. `first` tells what still goes out.
    const pair = [phoneSide, first];
    /** What of the phone `first` decoded from `from` on: nothing, once 1 s has passed. */
    const heardOf = (from) => firstAfter(first, phoneSide, from + 1_000);
    for (let run = 1; run <= mobileRuns; run += 1) {
      await first.join();
      const joined = phoneJoins();
      // Before anything of the phone goes out.
      await eventually(() => phone.said('start', joined), { timeout: 20_000, every: 20 });
      const early = await phone.ask('hold');
      await pause(8_000);
      const atStart = await firstAfter(first, phoneSide, early);
      const begins = await everyoneDecodes(pair, await phone.ask('resume'));

      const held = await phone.ask('hold');
      await pause(5_000);
      const inHold = await heardOf(held);
      const back = await everyoneDecodes(pair, await phone.ask('resume'));

      await phone.ask('hold');
      await phone.ask('mute');
      const mutedBack = await phone.ask('resume');
      await pause(5_000);
      const muted = await heardOf(mutedBack);
      const speaks = await everyoneDecodes(pair, await phone.ask('unmute'));

      for (let time = 0; time < 5; time += 1) {
        await phone.ask('hold');
        await phone.ask('resume');
      }
      const { on: goesOn, lacked } = await everyoneGoesOn(pair);
      const on =
        !atStart.sound &&
        !atStart.picture &&
        !inHold.sound &&
        !inHold.picture &&
        !muted.sound &&
        Boolean(muted.picture) &&
        goesOn &&
        [begins, back, speaks].every(({ worst }) => worst <= LIMIT);
      note(`hold ${run}`, on, {
        atStart,
        inHold,
        muted,
        lacked,
        begins: begins.worst,
        back: back.worst,
        speaks: speaks.worst,
      });
      if (!on) await failed(`hold-${run}`, [first]);
      await first.leave();
      await phoneLeaves();
      await out(ben);
    }
  }

  /** Cuts the phone's network, and gives it back. */
  const network = () => phone.network(homeserver, cutHosts);

  if (cases.includes('cut')) {
    const cut = await network();
    /** How often the phone wrote that it is in the call, after `at`. */
    const writes = async (at) => {
      const { chunk } = await ann.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=60`);
      return chunk.filter(
        (event) =>
          event.type === MEMBER &&
          event.state_key?.startsWith(`_${ann.userId}_`) &&
          event.origin_server_ts > at &&
          Object.keys(event.content).length > 0
      ).length;
    };
    // The homeserver leaves for a device it has not heard of for 26 s.
    const expected = cutSeconds > 30 ? 1 : 0;
    for (let run = 1; run <= mobileRuns; run += 1) {
      await inTwo();
      const at = Date.now();
      cut(true);
      await pause(cutSeconds * 1000);
      cut(false);
      const from = Date.now();
      const silent = await firstAfter(phoneSide, first, at + 8_000);
      const { times } = await everyoneDecodes([phoneSide, first], from);
      const worst = Math.max(...Object.values(times).map(({ sound }) => sound ?? Infinity));
      // Whatever would write once more has had its turn by then.
      await pause(12_000);
      const written = await writes(at);
      const on = worst <= 10_000 && !(silent.sound < from) && written === expected;
      note(`cut ${run}`, on, {
        worst,
        written,
        times,
        wasSilent: !(silent.sound < from),
        steps: phone.steps
          .filter((step) => step.at > at)
          .map((step) => [step.at - from, step.what]),
      });
      if (!on) await failed(`cut-${run}`, [first]);
      await pause(5_000);
      await end();
    }
  }

  // `slow`: all of the phone's network is. `late`: its way in is up at once,
  // and its way out only 12 s later. `torn`: the signalling breaks while the
  // microphone and the camera are being published.
  for (const name of ['slow', 'late', 'torn'].filter((one) => cases.includes(one))) {
    phone.adb('root');
    await pause(3_000);
    for (let run = 1; run <= mobileRuns; run += 1) {
      if (name === 'slow') phone.slow(slowMs);
      // So that there is time between the two.
      else phone.slow(1_500, process.env.SIGNAL_PORT);
      await first.join();
      const from = phoneJoins();
      if (name === 'torn') {
        await eventually(() => phone.said('media 1 connected', from), PATIENCE);
        await pause(500);
        phone.tear(true, process.env.SIGNAL_PORT);
        await pause(3_000);
        phone.tear(false, process.env.SIGNAL_PORT);
      }
      if (name === 'late') {
        await eventually(() => phone.said('media 1 connected', from), PATIENCE);
        await pause(2_300);
        phone.holdNew(true, cutHosts);
        await pause(12_000);
        phone.holdNew(false, cutHosts);
      }
      const { worst, times } = await everyoneDecodes([phoneSide, first], from, 90_000);
      const { on: goesOn, lacked } = await everyoneGoesOn([phoneSide, first]);
      phone.slow(0);
      const said = (what) =>
        phone.steps.filter((step) => step.at > from && step.what.includes(what));
      // The one connection comes about, however long it takes.
      const connections = said(' connected as').length;
      const givenUp = said('does not send').length;
      const on = worst < Infinity && goesOn && connections === 1 && givenUp === 0;
      const refused = said('not published').length;
      note(`${name} ${run}`, on, { worst, times, lacked, connections, givenUp, refused });
      if (!on) await failed(`${name}-${run}`, [first]);
      await end();
    }
  }

  if (cases.includes('tcp')) {
    // A network that lets no UDP through to the media servers.
    phone.adb('root');
    await pause(3_000);
    const blocked = (on) =>
      cutHosts.forEach((host) =>
        phone.shell(`iptables ${on ? '-I' : '-D'} OUTPUT -p udp -d ${host} -j DROP`)
      );
    for (let run = 1; run <= mobileRuns; run += 1) {
      blocked(true);
      await first.join();
      const from = phoneJoins();
      const { worst, times } = await everyoneDecodes([phoneSide, first], from, 60_000);
      const { on: goesOn, lacked } = await everyoneGoesOn([phoneSide, first]);
      const on = worst < Infinity && goesOn;
      note(`tcp ${run}`, on, { worst, times, lacked });
      if (!on) await failed(`tcp-${run}`, [first]);
      blocked(false);
      await end();
      // LiveKit's own switches are read by the first call of a process alone.
      phone.kill();
      await pause(3_000);
      await openApp(false);
      await pause(5_000);
    }
  }

  if (cases.includes('lens')) {
    const cut = await network();
    const films = (is) =>
      eventually(() => phone.filming() === is, { timeout: 10_000, every: 200 }).then(
        () => true,
        () => false
      );
    for (let run = 1; run <= mobileRuns; run += 1) {
      const from = phone.join(ann.userId, room, false);
      await eventually(() => phone.said('media 1 camera published', from), PATIENCE);
      const seen = { on: await films(true) };
      cut(true);
      await eventually(() => phone.said('media 1 reconnecting', from), PATIENCE);
      await phone.ask('camera off');
      seen.offInCut = await films(false);
      const back = Date.now();
      cut(false);
      // By the same connection, or by one in its place.
      await eventually(
        () =>
          phone.steps.some(({ at, what }) => at > back && /reconnected|connected as/.test(what)),
        PATIENCE
      );
      await pause(5_000);
      seen.offAfter = !phone.filming();
      await phone.ask('camera on');
      seen.onAgain = await films(true);
      const on = Object.values(seen).every(Boolean);
      note(`lens ${run}`, on, seen);
      if (!on) await failed(`lens-${run}`, []);
      await phoneLeaves();
    }
  }

  if (cases.includes('kill')) {
    for (let run = 1; run <= mobileRuns; run += 1) {
      await inTwo();
      const from = phone.kill();
      await eventually(async () => !(await inCall(ann)), { timeout: 90_000, every: 200 }).catch(
        () => {}
      );
      const homeserverSays = Date.now() - from;
      const peerSays = await eventually(
        async () => (await first.others()) === 0 && Date.now() - from,
        {
          timeout: 60_000,
          every: 200,
        }
      ).catch(() => Infinity);
      note(`kill ${run}`, Math.max(homeserverSays, peerSays) <= 30_000, {
        homeserverSays,
        peerSays,
      });
      await first.leave();
      await out(ben);
      await openApp(false);
    }
  }
  // Said as each call begins (`CallMedia.refusesPrivate`).
  const refuses = phone.steps.find(({ what }) => what.startsWith('elsewhere '))?.what;
  note('elsewhere', refuses === 'elsewhere true', { refuses });
} catch (error) {
  console.log(`FAIL the suite stopped: ${error.stack}`);
  results.push({ name: 'suite', passed: false });
  await failed('stopped', peers);
} finally {
  phone.close();
  await browser.close();
}
const count = (name) => {
  const of = results.filter((result) => result.name.startsWith(name));
  return `${name}: ${of.filter(({ passed }) => passed).length} of ${of.length}`;
};
console.log(cases.map(count).join(', '));
process.exit(results.every(({ passed }) => passed) ? 0 : 1);
