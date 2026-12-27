// Calls that ring, in a direct chat between the app on an emulator and somebody
// in a browser: started by each of the two, answered, declined, given up and
// left to ring. What counts is who the homeserver says is in the call.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (three), ANDROID_SERIAL,
//   PEER, PEER_URL, SHOTS as for `own-call.mjs`
//   CASES                   out-answered, out-declined, out-given-up, out-unanswered,
//                           out-group, out-unsent, out-late, out-lost, out-left, out-twice,
//                           in-answered, in-declined, in-given-up, in-behind

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from '../support/homeserver.mjs';
import { rawSignIn } from '../support/rawLink.mjs';
import { callRoom, peerMaker } from './peers.mjs';
import { PACKAGE, Phone } from './phone.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const serial = process.env.ANDROID_SERIAL ?? '';
const shots = process.env.SHOTS;
const MEMBER = 'org.matrix.msc3401.call.member';
const NOTIFICATION = 'org.matrix.msc4075.rtc.notification';
const PATIENCE = { timeout: 30_000 };
/** The answer to the next request with this in its address does not reach the phone. */
let keepsBack;
const way = http.createServer((asked, answers) => {
  const { method, url, headers } = asked;
  const on = http.request(new URL(url, homeserver), { method, headers }, (answer) => {
    if (keepsBack && url.includes(keepsBack)) {
      keepsBack = undefined;
      answer.resume();
      return;
    }
    answers.writeHead(answer.statusCode, answer.headers);
    answer.pipe(answers);
  });
  on.on('error', () => answers.destroy());
  answers.on('close', () => on.destroy());
  asked.pipe(on);
});
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const phone = new Phone(serial);
const { browser, makePeer } = await peerMaker(chromium);
const results = [];

try {
  const [ann, ben, cleo] = await Promise.all(
    accounts.slice(0, 3).map((account) => device(homeserver, account))
  );
  // A chat for each case: Dirac lets one person ring a room three times in ten minutes.
  let room;
  const inCall = async (who) =>
    (await ann.get(`/rooms/${encodeURIComponent(room)}/state`)).some(
      (each) =>
        each.type === MEMBER &&
        each.state_key.startsWith(`_${who.userId}_`) &&
        Object.keys(each.content ?? {}).length > 0
    );
  /** How long it took until just these are in the call. */
  const inIt = async (...who) => {
    const from = Date.now();
    await eventually(
      async () =>
        (await inCall(ann)) === who.includes(ann) && (await inCall(ben)) === who.includes(ben),
      { timeout: 30_000, every: 200 }
    );
    return Date.now() - from;
  };

  // What the phone asks of the homeserver goes through here, so that an answer can be kept back.
  const { port } = new URL(homeserver);
  await new Promise((resolve) => {
    way.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const at = /** @type {import('node:net').AddressInfo} */ (way.address());
  phone.adb('reverse', `tcp:${port}`, `tcp:${at.port}`);
  phone.shell(`pm clear ${PACKAGE}`);
  phone.allow();
  phone.shell('input keyevent KEYCODE_WAKEUP');
  phone.shell('wm dismiss-keyguard');
  const page = await phone.openApp();
  await rawSignIn(page, homeserver, accounts[0]);
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  // The way in above took the page's own link to the backend.
  await page.reload();
  await pause(8_000);
  const other = await makePeer('first', accounts[1], ben.userId);

  const card = page.getByRole('alertdialog', { name: /^Call from / });
  const press = (name) => card.getByRole('button', { name, exact: true }).click(PATIENCE);
  const rung = page.getByText('Ringing…', { exact: true });
  const tiles = (count) =>
    eventually(async () => (await page.locator('[data-call-tile]').count()) === count, PATIENCE);
  const shot = (name) => {
    phone.shell('screencap -p /sdcard/own-ring.png');
    phone.adb('pull', '/sdcard/own-ring.png', `${shots}/${name}.png`);
  };
  /** What a case needs beside an encrypted chat of the phone's user with the other one. */
  const chats = {
    'out-group': () => callRoom(ann, [ben, cleo], { direct: true, plain: true }),
    'out-late': () => callRoom(ann, [ben], { direct: true, plain: true }),
    'out-twice': () => callRoom(ann, [ben], { direct: true, plain: true }),
    'out-left': async () => {
      const id = await callRoom(ann, [ben, cleo], { direct: true, plain: true });
      const at = `/rooms/${encodeURIComponent(id)}`;
      const focus = { type: 'livekit', livekit_service_url: homeserver, livekit_alias: id };
      await cleo.put(`${at}/state/${MEMBER}/${encodeURIComponent(`_${cleo.userId}_LEFT_m.call`)}`, {
        application: 'm.call',
        call_id: '',
        scope: 'm.room',
        device_id: 'LEFT',
        membershipID: `${cleo.userId}:LEFT`,
        expires: 14_400_000,
        focus_active: { type: 'livekit', focus_selection: 'multi_sfu' },
        foci_preferred: [focus],
      });
      await cleo.post(`${at}/leave`, {});
      return id;
    },
    'out-unsent': async () => {
      // Of the other one, who lets nobody ring here.
      const theirs = await callRoom(ben, [ann], {
        direct: true,
        plain: true,
        preset: 'private_chat',
      });
      const levels = `/rooms/${encodeURIComponent(theirs)}/state/m.room.power_levels/`;
      const now = await ben.get(levels);
      await ben.put(levels, { ...now, events: { ...now.events, [NOTIFICATION]: 100 } });
      return theirs;
    },
  };
  const newChat = async (name) => {
    room = await (chats[name] ?? (() => callRoom(ann, [ben], { direct: true })))();
    await other.open(room, 'direct');
    await page.evaluate((id) => {
      window.location.hash = `#/direct/${encodeURIComponent(id)}/`;
    }, room);
    await page.getByTestId('room-call').waitFor(PATIENCE);
    await pause(2_000);
  };
  /** The phone starts a call, and the other one's device rings. */
  const start = () => page.getByTestId('room-call').click(PATIENCE);
  const out = async () => {
    await start();
    await rung.waitFor(PATIENCE);
    await other.ring.waitFor(PATIENCE);
  };
  /** The phone's rings in a chat that is not encrypted, the last one first. */
  const itsRings = async () => {
    const { chunk } = await ann.get(`/rooms/${encodeURIComponent(room)}/messages?dir=b&limit=50`);
    return chunk.filter(({ type }) => type === NOTIFICATION);
  };
  const itsRing = () => eventually(async () => (await itsRings())[0], PATIENCE);
  const declines = (who, ring) =>
    who.put(
      `/rooms/${encodeURIComponent(room)}/send/org.matrix.msc4310.rtc.decline/${randomUUID()}`,
      { 'm.relates_to': { rel_type: 'm.reference', event_id: ring } }
    );
  const phoneEnds = async () => {
    await page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
  };
  const callGone = () =>
    eventually(async () => (await page.getByTestId('call-stage').count()) === 0, PATIENCE);
  // Element Web has no tiles while a call is small.
  const seesPhone = async () => {
    if (process.env.PEER === 'element') return;
    await eventually(async () => (await other.others()) === 1, PATIENCE);
  };
  const ringGone = (ring) => ring.waitFor({ state: 'hidden', ...PATIENCE });
  const unanswered = async () => {
    const from = Date.now();
    await eventually(async () => !(await inCall(ann)), { timeout: 120_000, every: 500 });
    const rang = Date.now() - from;
    await callGone();
    assert.ok(rang > 80_000 && rang < 105_000, `${rang} ms`);
    return { rang };
  };
  /** The other one calls, whoever answers. */
  const comesIn = async () => {
    await other.join();
    await card.waitFor(PATIENCE);
  };

  const all = {
    'out-answered': async () => {
      await out();
      for (const [name, look] of [
        ['up', 'settings put system user_rotation 0'],
        ['side', 'settings put system user_rotation 1'],
      ]) {
        phone.shell('settings put system accelerometer_rotation 0');
        phone.shell(look);
        await pause(1_500);
        shot(`ringing-${name}`);
      }
      phone.shell('settings put system user_rotation 0');
      await other.answer('Voice');
      const both = await inIt(ann, ben);
      await tiles(2);
      await ringGone(rung);
      await seesPhone();
      await pause(3_000);
      assert.ok((await inCall(ann)) && (await inCall(ben)), 'they stay');
      await other.leave();
      await inIt(ann);
      await tiles(1);
      assert.equal(await rung.count(), 0, 'who was there is not rung again');
      await phoneEnds();
      return { both };
    },
    'out-declined': async () => {
      await out();
      await other.answer('Decline');
      const gone = await inIt();
      await callGone();
      assert.ok(gone < 5_000, `${gone} ms`);
      return { gone };
    },
    'out-given-up': async () => {
      await out();
      await phoneEnds();
      await ringGone(other.ring);
      return { gone: await inIt() };
    },
    'out-unanswered': async () => {
      await out();
      const told = await unanswered();
      await ringGone(other.ring);
      return told;
    },
    // Somebody left the chat in the middle of a call, and is in it for good by the state.
    'out-left': async () => {
      await start();
      await itsRing();
      return unanswered();
    },
    // The homeserver has the ring, and its answer takes too long.
    'out-twice': async () => {
      // The first ring in a new chat can be held back.
      await start();
      await itsRing();
      await phoneEnds();
      await inIt();
      await callGone();
      await pause(3_000);
      keepsBack = NOTIFICATION;
      await start();
      await rung.waitFor(PATIENCE);
      assert.equal(keepsBack, undefined, 'the first answer was kept back');
      const [last, ...before] = await itsRings();
      assert.equal(before.length, 1, 'it is one ring');
      await declines(ben, last.event_id);
      const gone = await inIt();
      await callGone();
      return { gone };
    },
    'out-group': async () => {
      await start();
      const ring = await itsRing();
      const another = await ben.send(room, 'no ring');
      for (let old = 0; old < 40; old += 1) await declines(ben, another);
      await declines(ben, ring.event_id);
      await pause(5_000);
      assert.ok(await inCall(ann), 'it rings on for the other one');
      await declines(cleo, ring.event_id);
      const gone = await inIt();
      await callGone();
      return { gone };
    },
    'out-unsent': async () => {
      await start();
      await inIt(ann);
      for (let look = 0; look < 12; look += 1) {
        assert.equal(await rung.count(), 0, 'nobody is rung');
        await pause(500);
      }
      await tiles(2);
      await phoneEnds();
      return {};
    },
    'out-late': async () => {
      await start();
      const { origin_server_ts: at } = await itsRing();
      // Of a device that pressed Answer in the last second, and came after it.
      const state = await ann.get(`/rooms/${encodeURIComponent(room)}/state`);
      const { content } = state.find(({ type }) => type === MEMBER);
      const key = `/rooms/${encodeURIComponent(room)}/state/${MEMBER}/${encodeURIComponent(
        `_${ben.userId}_LATE_m.call`
      )}`;
      await pause(at + 91_500 - Date.now());
      await ben.put(key, {
        ...content,
        device_id: 'LATE',
        membershipID: `${ben.userId}:LATE`,
      });
      await pause(at + 104_000 - Date.now());
      assert.ok(await inCall(ann), 'whoever comes last finds the caller there');
      await tiles(2);
      await ben.put(key, {});
      await phoneEnds();
      return {};
    },
    'out-lost': async () => {
      const cut = await phone.network(homeserver, (process.env.CUT_HOSTS ?? '').split(','));
      await out();
      cut(true);
      try {
        await other.ring.waitFor({ state: 'hidden', timeout: 45_000 });
        // Alone in the call, the phone takes half a minute to see that it is away.
        await rung.waitFor({ state: 'detached', timeout: 30_000 });
      } finally {
        cut(false);
      }
      const from = Date.now();
      await other.ring.waitFor(PATIENCE);
      const again = Date.now() - from;
      await rung.waitFor(PATIENCE);
      await other.answer('Voice');
      await inIt(ann, ben);
      await tiles(2);
      await phoneEnds();
      await other.leave().catch(() => {});
      return { again };
    },
    'in-answered': async () => {
      await comesIn();
      await press('Voice');
      const both = await inIt(ann, ben);
      await tiles(2);
      await ringGone(card);
      await seesPhone();
      assert.equal(await rung.count(), 0, 'nobody is rung by an answer');
      await phoneEnds();
      await other.leave().catch(() => {});
      return { both };
    },
    'in-declined': async () => {
      await comesIn();
      await press('Decline');
      return { gone: await inIt() };
    },
    'in-given-up': async () => {
      await comesIn();
      await other.leave();
      await ringGone(card);
      return {};
    },
    'in-behind': async () => {
      phone.shell('input keyevent KEYCODE_HOME');
      await pause(2_000);
      await other.join();
      const told = () =>
        phone.shell('dumpsys notification --noredact').includes('String (Incoming call)');
      await eventually(told, PATIENCE);
      await phone.openApp();
      await card.waitFor(PATIENCE);
      await eventually(() => !told(), PATIENCE);
      await press('Decline');
      return { gone: await inIt() };
    },
  };
  for (const name of (process.env.CASES ?? Object.keys(all).join(',')).split(',')) {
    try {
      await newChat(name);
      console.log(`pass ${name} ${JSON.stringify(await all[name]())}`);
      results.push(true);
    } catch (error) {
      results.push(false);
      console.log(`FAIL ${name}: ${error.stack}`);
      shot(`failed-${name}`);
      const pid = phone.shell(`pidof ${PACKAGE} || true`).split(' ')[0];
      const said = pid ? phone.adb('logcat', '-d', '-v', 'time', `--pid=${pid}`) : 'no app';
      writeFileSync(`${shots}/failed-${name}.log`, said);
      await other.page.screenshot({ path: `${shots}/failed-${name}-other.png` });
      const end = page.getByRole('button', { name: 'End', exact: true });
      await end
        .first()
        .click({ timeout: 2_000 })
        .catch(() => {});
      await other.leave().catch(() => {});
    }
    await inIt().catch(() => {});
    await pause(2_500);
  }
} catch (error) {
  console.log(`FAIL the suite stopped: ${error.stack}`);
  results.push(false);
} finally {
  phone.close();
  await browser.close();
}
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
