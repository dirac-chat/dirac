// Whether the others go on seeing the phone: while it is turned, in front and
// behind another app, on a machine that is too slow for its pictures, and after
// its connection was lost. In the app on an emulator, never on a real phone,
// with one other person in a browser. What counts is what that browser's
// connection decodes.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (two), ANDROID_SERIAL,
//   PEER, PEER_URL, SHOTS as for `own-call.mjs`
//   CASES                   blur, turns, signal, lost, twice, amid; after blur the background
//                           stays blurred; twice loses each connection again soon after it
//                           is back, amid at once, while the camera is still being published;
//                           log ends a call with an error and then looks through the whole
//                           system log for a server, a room or a person (alone, as for the
//                           others all of the app's lines are switched on)
//   TURNS                   how often it is turned (default 12)
//   LOSSES                  how often the connection is lost (default 40)
//   SIGNAL_PORT             the port of the media server's signalling
//   CUT_HOSTS               addresses of the media server

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from '../support/homeserver.mjs';
import { rawSignIn } from '../support/rawLink.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { PACKAGE, Phone } from './phone.mjs';
import { sends } from './portraits.mjs';

/* eslint-disable no-await-in-loop */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const serial = process.env.ANDROID_SERIAL ?? '';
const shots = process.env.SHOTS;
const cases = (process.env.CASES ?? 'turns,lost,blur').split(',');
const turns = Number(process.env.TURNS ?? 12);
const losses = Number(process.env.LOSSES ?? 40);
const signalPort = process.env.SIGNAL_PORT ?? '23880';
const hosts = (process.env.CUT_HOSTS ?? '').split(',').filter(Boolean);
/** A picture that stands for longer than this is one that stands still. */
const STILL_MS = 3_000;
const PATIENCE = { timeout: 60_000 };
assert.ok(serial.startsWith('emulator-'), 'only on an emulator');
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const phone = new Phone(serial);
const { browser, makePeer } = await peerMaker(chromium);
let failures = 0;
const note = (name, passed, details) => {
  if (!passed) failures += 1;
  console.log(`${passed ? 'pass' : 'FAIL'} ${name} ${details}`);
};

try {
  const [ann, ben] = await Promise.all(
    accounts.slice(0, 2).map((account) => device(homeserver, account))
  );
  const room = await callRoom(ann, [ben]);
  phone.shell(`pm clear ${PACKAGE}`);
  phone.allow();
  phone.adb('logcat', '-G', '16M');
  phone.adb('logcat', '-b', 'all', '-c');
  phone.shell('settings put system accelerometer_rotation 0');
  const turn = (side) => phone.shell(`settings put system user_rotation ${side ? 1 : 0}`);
  turn(false);
  phone.shell(`setprop log.tag.dirac-all ${cases.includes('log') ? 'INFO' : 'DEBUG'}`);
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
  await page.reload();
  await pause(8_000);
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, room);
  await page.getByTestId('room-call').click(PATIENCE);
  const other = await makePeer('person1', accounts[1], ben.userId, { sends: sends(1, true) });
  await other.open(room);
  await other.join();
  await eventually(async () => (await page.locator('[data-call-tile]').count()) === 2, PATIENCE);
  const process0 = phone.shell(`pidof ${PACKAGE}`);
  const lives = () => phone.shell(`pidof ${PACKAGE} || true`) === process0;
  const decoded = async () =>
    (await other.incoming()).reduce((sum, one) => sum + (one.decoded ?? 0), 0);
  await eventually(async () => (await decoded()) > 0, PATIENCE);
  await pause(3_000);

  if (cases.includes('blur')) {
    // How much is to be seen of each picture there: how far neighbouring dots differ.
    const edges = async () =>
      (
        await Promise.all(
          other.page.frames().map((frame) =>
            frame.evaluate(() =>
              [...document.querySelectorAll('video')]
                .filter(({ videoWidth }) => videoWidth > 0)
                .map((video) => {
                  const canvas = document.createElement('canvas');
                  [canvas.width, canvas.height] = [160, 160];
                  const context = canvas.getContext('2d');
                  context.drawImage(video, 0, 0, 160, 160);
                  const { data } = context.getImageData(0, 0, 160, 160);
                  let sum = 0;
                  for (let at = 4; at < data.length; at += 4)
                    if ((at / 4) % 160) sum += (data[at + 1] - data[at - 3]) ** 2;
                  return Math.round(sum / 2560) / 10;
                })
            )
          )
        )
      ).flat();
    const blur = async () => {
      await page.getByRole('button', { name: 'Call options' }).click(PATIENCE);
      await page.getByText('Call Settings').click(PATIENCE);
      await page.getByRole('switch', { name: 'Blur My Background' }).click(PATIENCE);
      await page.keyboard.press('Escape');
      await pause(6_000);
      return edges();
    };
    const plain = await edges();
    const blurred = await blur();
    const again = await blur();
    const last = await blur();
    const softer = plain.some(
      (was, at) => blurred[at] < was / 2 && again[at] > was / 1.5 && last[at] < was / 2
    );
    // A finder that does not run blurs just as well where nobody is to be seen.
    const said = phone.adb('logcat', '-d', '-s', 'dirac:I');
    const finds = said.includes('finding the person takes') && !said.includes('cannot be found');
    const goes = await decoded();
    await pause(1_500);
    const passes = softer && finds && (await decoded()) > goes && lives();
    note('blur', passes, JSON.stringify({ plain, blurred, again, last, finds }));
    if (shots) {
      phone.shell('screencap -p /sdcard/own-blur.png');
      phone.adb('pull', '/sdcard/own-blur.png', `${shots}/blur.png`);
      await other.page.screenshot({ path: `${shots}/blur-other.png` });
    }
  }

  if (cases.includes('log')) {
    phone.adb('root');
    await pause(3_000);
    const refuse = (on, port) =>
      phone.shell(
        `iptables -${
          on ? 'I' : 'D'
        } OUTPUT -p tcp --dport ${port} -j REJECT --reject-with tcp-reset`
      );
    // The media server is lost and comes back, too: that is written down as well.
    refuse(true, signalPort);
    await pause(4_000);
    refuse(false, signalPort);
    await pause(8_000);
    await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
    await pause(4_000);
    const { host, port } = new URL(homeserver);
    refuse(true, port);
    await page.getByTestId('room-call').click(PATIENCE);
    const ended = () =>
      phone
        .adb('logcat', '-d', '-s', 'dirac:I')
        .match(/ended .*/g)
        ?.slice(1) ?? [];
    await eventually(async () => ended().length > 0, PATIENCE).catch(() => {});
    refuse(false, port);
    await pause(3_000);
    const lines = phone.adb('logcat', '-d', '-b', 'all').split('\n');
    const secret = {
      homeserver: host,
      name: ann.userId.split(':').slice(1).join(':'),
      room: room.slice(1).split(':')[0],
      ann: ann.userId.slice(1).split(':')[0],
      ben: ben.userId.slice(1).split(':')[0],
      signalling: `:${signalPort}`,
      ...Object.fromEntries(hosts.map((one, at) => [`media ${at}`, one.replace(/[^.]+$/, '')])),
      token: 'syt_',
      access: 'access_token',
      jwt: 'eyJ',
    };
    // Which of it, and whose lines: never the lines themselves.
    const found = Object.entries(secret).flatMap(([what, text]) => {
      const of = lines.filter((line) => line.includes(text));
      const tags = [...new Set(of.map((line) => line.slice(33).split(':')[0].trim()))];
      return of.length ? [`${what}: ${of.length} by ${tags.slice(0, 6).join(', ')}`] : [];
    });
    note(
      'log',
      found.length === 0 && ended().length > 0,
      JSON.stringify({ lines: lines.length, ended: ended(), found })
    );
  }

  /** Notes each time the phone's picture stands still for the others, until it is stopped. */
  const watching = async (stood, doing) => {
    let [stop, last, since] = [false, await decoded(), Date.now()];
    const watch = (async () => {
      while (!stop) {
        const now = await decoded();
        if (now !== last) {
          const still = Date.now() - since;
          if (still > STILL_MS) stood.push(`${still} ms up to ${doing()}`);
          [last, since] = [now, Date.now()];
        }
        await pause(300);
      }
      if (Date.now() - since > STILL_MS) stood.push('until the end');
    })();
    return () => {
      stop = true;
      return watch;
    };
  };

  if (cases.includes('signal')) {
    // The media server's signalling alone is away, for less than the 10 s in
    // which LiveKit takes it up again. Pictures go on, on the same connection.
    phone.adb('root');
    await pause(3_000);
    const stood = [];
    let round = 0;
    const stop = await watching(stood, () => `loss ${round}`);
    const rule = `OUTPUT -p tcp --dport ${signalPort} -j REJECT --reject-with tcp-reset`;
    while (round < 3) {
      round += 1;
      phone.shell(`iptables -I ${rule}`);
      await pause(8_000);
      phone.shell(`iptables -D ${rule}`);
      await pause(6_000);
    }
    await stop();
    const givenUp = phone
      .adb('logcat', '-d', '-s', 'dirac:I')
      .split('\n')
      .filter((line) => /came back (and|without)|does not send|disconnected/.test(line)).length;
    note(
      'signal',
      stood.length === 0 && givenUp === 0 && lives(),
      JSON.stringify({ stood, givenUp, lives: lives() })
    );
  }

  if (cases.includes('turns')) {
    const stood = [];
    let doing = '';
    const stop = await watching(stood, () => doing);
    for (let round = 0; round < turns; round += 1) {
      const side = round % 2 === 0;
      doing = `turn ${round + 1}, in front`;
      phone.shell(`am start -n ${PACKAGE}/.MainActivity`);
      turn(side);
      await pause(7_000);
      doing = `turn ${round + 1}, behind`;
      phone.shell('am start -a android.settings.SETTINGS');
      await pause(2_500);
      turn(!side);
      await pause(7_000);
    }
    await stop();
    phone.shell(`am start -n ${PACKAGE}/.MainActivity`);
    // Without it, this run has not shown what it is for.
    const slowed = phone
      .adb('logcat', '-d')
      .split('\n')
      .filter((line) => line.includes('action AdaptDown') && !line.includes('Rust')).length;
    // With the background blurred: what that took last.
    const took = phone
      .adb('logcat', '-d', '-s', 'dirac:I')
      .match(/finding the person takes .*/g)
      ?.pop();
    note(
      'turns',
      stood.length === 0 && lives(),
      JSON.stringify({ stood, slowed, took, lives: lives() })
    );
  }

  const loss = ['amid', 'twice', 'lost'].find((name) => cases.includes(name));
  if (loss) {
    phone.adb('root');
    await pause(3_000);
    const rules = [
      `OUTPUT -p tcp --dport ${signalPort} -j REJECT --reject-with tcp-reset`,
      ...hosts.map((host) => `OUTPUT -p udp -d ${host} -j DROP`),
    ];
    const cut = (on) => rules.forEach((rule) => phone.shell(`iptables -${on ? 'I' : 'D'} ${rule}`));
    // The phone itself does it: what is between the two takes a tenth of a second.
    const cutAsItIsBack = () => {
      const all = (on) => rules.map((rule) => `iptables -${on ? 'I' : 'D'} ${rule}`).join('; ');
      const waits = `logcat -s dirac:I -T $(date +%s).000 | grep -m1 ' reconnected'`;
      phone.shell(
        `echo '${waits.replaceAll("'", '"')} && { ${all(true)}; sleep 0.6; ${all(
          false
        )}; }' > /data/local/tmp/amid.sh`
      );
      phone.shell('nohup timeout 60 sh /data/local/tmp/amid.sh >/dev/null 2>&1 &');
    };
    /** Until the others see the phone's picture move; how long that takes. */
    const seen = async () => {
      const from = Date.now();
      let [moves, was] = [0, await decoded()];
      while (moves < 3 && Date.now() - from < 40_000) {
        await pause(500);
        const now = await decoded();
        moves = now > was ? moves + 1 : 0;
        was = now;
      }
      return moves < 3 ? undefined : Date.now() - from;
    };
    // The app's own steps, read after each loss: the phone's log forgets within minutes.
    const steps = new Set();
    const listen = () =>
      phone
        .adb('logcat', '-d', '-s', 'dirac:I')
        .split('\n')
        .filter((line) => line.includes(' media '))
        .forEach((line) => steps.add(line.trim()));
    let [round, worst, fine] = [0, 0, true];
    while (round < losses && fine) {
      round += 1;
      const radio = loss !== 'amid' && round % 2 === 1;
      cut(true);
      if (radio) phone.shell('svc wifi disable');
      await pause(loss === 'amid' ? 12_000 : [600, 2_500, 6_000, 12_000][round % 4]);
      if (loss === 'amid') cutAsItIsBack();
      cut(false);
      if (radio) phone.shell('svc wifi enable');
      let back = await seen();
      // Lost again as it has just come back, a little later each time.
      if (loss === 'twice' && back !== undefined) {
        await pause((round * 300) % 2_100);
        cut(true);
        await pause(600);
        cut(false);
        back = await seen();
      }
      worst = Math.max(worst, back ?? Infinity);
      fine = back !== undefined && lives();
      await pause(2_000);
      listen();
    }
    // How often it asked something of a connection it had disposed (prepare-android-own-calls.mjs).
    const refused = phone
      .adb('logcat', '-d')
      .split('\n')
      .filter((line) => line.includes('PeerConnection was disposed: ')).length;
    // How often LiveKit came back only in part, so that the app connected anew.
    const anew = [...steps].filter((line) => /came back (and|without)/.test(line)).length;
    if (shots) writeFileSync(`${shots}/steps-${serial}.log`, [...steps].join('\n'));
    note(loss, fine, JSON.stringify({ round, worst, anew, refused, lives: lives() }));
    if (!lives()) console.log(phone.adb('logcat', '-d', '-b', 'crash').slice(0, 2_500));
  }
} catch (error) {
  failures += 1;
  console.log(`FAIL the suite stopped: ${error.stack}`);
} finally {
  if (failures && shots) {
    writeFileSync(`${shots}/steady-${serial}.log`, phone.adb('logcat', '-d', '-b', 'main,crash'));
  }
  phone.close();
  await browser.close();
}
process.exit(failures ? 1 : 0);
