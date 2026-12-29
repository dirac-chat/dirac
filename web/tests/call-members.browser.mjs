// Who hears whom in an encrypted room's call while its people change: four
// accounts of the real app, each in a browser profile of its own, with real
// media through a LiveKit SFU. One starts the call and a second joins; a third
// joins during it; that one is removed from the room and must get no later
// key, while the others go on; and the fourth is invited, joins the room and
// at once its call, which has those in it ask for no member list. It does so
// once more while the homeserver turns down every request for the list: the
// others go on hearing each other. Then a call starts in a new room while the
// list is turned down. Last, the fourth signs in anew while a call runs in a
// room where others wrote since: its room list and the room show the call.
//
// "Heard" and "seen" are what the decoder gives out: the energy of the
// decoded sound, the frames of the decoded picture. A packet that could not
// be decrypted never gets there.
//
// Each account signs in through a proxy of its own (`support/rtcProxy.mjs`),
// which offers the JWT service in DIRAC_TEST_RTC_FOCUS and lists whom the
// account sends to-device messages.
//
//   DIRAC_TEST_HOMESERVER, DIRAC_TEST_ACCOUNTS (four)
//   DIRAC_TEST_RTC_FOCUS         the JWT service
//   BACKEND_TEST_URL             the app (default http://127.0.0.1:8096)
//   CALL_TEST_BROWSER            chromium (default) or firefox
//   CALL_TEST_PORT_BASE          four free ports from here (default 8703)
//   CALL_MEMBERS_ROUNDS          how often someone joins the room and at once
//                                its call (default 3)
//   CALL_MEMBERS_DELAY_MS        how long the homeserver takes for a member
//                                list more than it does, in those rounds
//                                (default 0)
//   CALL_MEMBERS_REFUSED_MS      how long the member list is turned down while
//                                someone comes to a running call (default 60000)
//   CALL_MEMBERS_LIMIT_MS        how long the member list is turned down
//                                (default 20000)
//   CALL_MEMBERS_SETTLE_MS       how long the first three are in a call of
//                                the room before the first one measured, for
//                                its member list to come (default: no call)
//   CALL_TEST_SCREENSHOTS        a folder for captures of a failure and of
//                                the call without a member list

import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright-core';
import {
  allowCalls,
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
} from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { report, scrubber } from './support/scrub.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const engine = process.env.CALL_TEST_BROWSER ?? 'chromium';
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
const portBase = Number(process.env.CALL_TEST_PORT_BASE ?? 8703);
const rounds = Number(process.env.CALL_MEMBERS_ROUNDS ?? 3);
const delayMs = Number(process.env.CALL_MEMBERS_DELAY_MS ?? 0);
const refusedMs = Number(process.env.CALL_MEMBERS_REFUSED_MS ?? 60_000);
const limitMs = Number(process.env.CALL_MEMBERS_LIMIT_MS ?? 20_000);
const settleMs = Number(process.env.CALL_MEMBERS_SETTLE_MS ?? 0);
const shots = process.env.CALL_TEST_SCREENSHOTS;
if (!homeserver || accounts.length < 4 || !focus) {
  console.error(
    'call-members: DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and four DIRAC_TEST_ACCOUNTS are needed'
  );
  process.exit(1);
}

if (!['chromium', 'firefox'].includes(engine)) {
  console.error(`call-members: no CALL_TEST_BROWSER ${engine} here`);
  process.exit(1);
}

const { scrub, learn } = scrubber(homeserver);
learn(focus);
const PATIENCE = { timeout: 60_000 };
const MEMBER = 'org.matrix.msc3401.call.member';
const pause = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const proxies = await Promise.all(
  accounts
    .slice(0, 4)
    .map((_, index) => startRtcProxy({ homeserver, focus, port: portBase + index }))
);
const browser =
  engine === 'firefox'
    ? await firefox.launch({
        headless: true,
        firefoxUserPrefs: {
          'media.navigator.streams.fake': true,
          'media.navigator.permission.disabled': true,
          'media.autoplay.default': 0,
          // The test's call server may be on this machine.
          'media.peerconnection.ice.loopback': true,
          'media.peerconnection.ice.obfuscate_host_addresses': false,
        },
      })
    : await chromium.launch({
        headless: true,
        args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
      });
const errors = [];
const results = {};
/** What the suite is at, for the error that ends it. */
let step = 'signing in';

/**
 * In Element Call's frame, `__call` keeps what came of the others: `samples`,
 * five a second, of every incoming track (the energy of the decoded sound or
 * the frames of the decoded picture so far), `firsts`, when each track first
 * gave something out, and `keys`, the media keys it was given (sender and
 * index, never the key). In the app's page `__asked` keeps whom
 * Element Call asked to send its own key, with the key's index.
 */
const watchCall = () => {
  const page = /** @type {any} */ (window);
  const keyOf = (data) =>
    data?.type === 'io.element.call.encryption_keys' || data?.type === 'm.rtc.encryption_key';
  const indexIn = (content) => content?.keys?.index ?? content?.media_key?.index ?? null;
  if (!window.location.pathname.includes('/element-call/')) {
    page.__asked = [];
    window.addEventListener('message', ({ data }) => {
      if (data?.api !== 'fromWidget' || data.action !== 'send_to_device' || data.response) return;
      if (!keyOf(data.data)) return;
      Object.entries(data.data.messages ?? {}).forEach(([user, devices]) =>
        Object.values(devices).forEach((content) =>
          page.__asked.push({ at: Date.now(), user, index: indexIn(content) })
        )
      );
    });
    return;
  }
  const call = { samples: [], firsts: {}, keys: [] };
  page.__call = call;
  window.addEventListener('message', ({ data }) => {
    if (data?.api !== 'toWidget' || data.action !== 'send_to_device' || data.response) return;
    if (!keyOf(data.data)) return;
    call.keys.push({ at: Date.now(), user: data.data.sender, index: indexIn(data.data.content) });
  });
  const Native = page.RTCPeerConnection;
  const peers = [];
  page.RTCPeerConnection = class extends Native {
    constructor(...given) {
      super(...given);
      peers.push(this);
    }
  };
  setInterval(async () => {
    const all = await Promise.all(peers.map((peer) => peer.getStats().catch(() => new Map())));
    const tracks = {};
    all.forEach((stats, index) =>
      stats.forEach((entry) => {
        if (entry.type !== 'inbound-rtp') return;
        tracks[`${index}/${entry.kind}/${entry.ssrc}`] =
          entry.kind === 'audio' ? entry.totalAudioEnergy ?? 0 : entry.framesDecoded ?? 0;
      })
    );
    const at = Date.now();
    Object.entries(tracks).forEach(([track, value]) => {
      // The beep's energy, not the dither of a silent decoder.
      const given = track.includes('/audio/') ? value > 1e-5 : value > 0;
      if (given) call.firsts[track] ??= at;
    });
    call.samples.push({ at, tracks });
  }, 200);
};

const signIn = async (index, userId) => {
  const through = `http://127.0.0.1:${portBase + index}`;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    // Firefox knows no such permissions and asks for none here.
    ...(engine === 'chromium' ? { permissions: ['microphone', 'camera'] } : {}),
  });
  await context.route(
    (url) => url.pathname === '/config.json',
    (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [through],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  await context.addInitScript(watchCall);
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  const lines = [];
  page.on('pageerror', (error) => errors.push(`${index}: ${error.message}`));
  page.on('console', (message) => lines.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${base}/#/login/${encodeURIComponent(through)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[index].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[index].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  return { page, lines, index };
};

const callFrame = (page) => page.frames().find((each) => each.url().includes('/element-call/'));
/** What the frame of `page` kept under `name`, or nothing without a call. */
const kept = async ({ page }, name) =>
  callFrame(page)
    ?.evaluate((key) => /** @type {any} */ (window).__call[key], name)
    .catch(() => undefined);
const askedOf = ({ page }) => page.evaluate(() => /** @type {any} */ (window).__asked);

/** When each incoming sound and picture first gave something out, in order. */
const firsts = async (session) => {
  const found = Object.entries((await kept(session, 'firsts')) ?? {});
  const of = (kind) =>
    found
      .filter(([track]) => track.includes(`/${kind}/`))
      .map(([, at]) => at)
      .sort((a, b) => a - b);
  return { audio: of('audio'), video: of('video') };
};
/** The tracks that already gave something out in `session`'s call. */
const known = async (session) => {
  const { audio, video } = await firsts(session);
  return { audio: audio.length, video: video.length };
};
/**
 * Waits until `count` more people are heard and seen in `session`'s call than
 * `before`; when the last of them was, first heard and first seen.
 */
const hears = (session, count = 1, before = { audio: 0, video: 0 }, timeout = 90_000) =>
  eventually(
    async () => {
      const { audio, video } = await firsts(session);
      const heard = audio[before.audio + count - 1];
      const seen = video[before.video + count - 1];
      return heard && seen ? { heard, seen } : undefined;
    },
    { timeout, every: 250 }
  ).catch(async () => {
    const last = (await kept(session, 'samples'))?.pop();
    const keys = (await kept(session, 'keys')) ?? [];
    throw new Error(
      `account ${session.index} hears or sees too few: ${JSON.stringify(
        Object.values(last?.tracks ?? {})
      )}, ${keys.length} keys arrived`
    );
  });

/** The names of the tracks that already gave something out in `session`'s call. */
const heardTracks = async (session) => Object.keys((await kept(session, 'firsts')) ?? {});

/**
 * The longest time between `from` and `to` in which one of `tracks` gave
 * nothing: the longest of the sounds' and of the pictures'.
 */
const longestGap = (samples, tracks, from, to) => {
  const within = samples.filter(({ at }) => at >= from && at <= to);
  const gap = (kind) => {
    let longest = 0;
    let counted = 0;
    tracks
      .filter((track) => track.includes(`/${kind}/`))
      .forEach((track) => {
        let since = from;
        let before = within[0]?.tracks[track] ?? 0;
        let most = 0;
        within.forEach(({ at, tracks: given }) => {
          const now = given[track] ?? before;
          // Firefox counts anew when somebody comes to the call.
          if (now < before) before = now;
          if (now > before + (kind === 'audio' ? 1e-5 : 0)) {
            most = Math.max(most, at - since);
            since = at;
            before = now;
          }
        });
        counted += 1;
        longest = Math.max(longest, most, to - since);
      });
    return { ms: longest, tracks: counted };
  };
  return { audio: gap('audio'), video: gap('video') };
};

const seconds = (ms) => Number((ms / 1000).toFixed(1));

const run = async (sessions) => {
  const people = await Promise.all(
    accounts.slice(0, 4).map((account) => device(homeserver, account))
  );
  const [ann, ben, cleo, dan] = people;
  const encryptedRoom = async (name, others) => {
    const id = await ann.createRoom({
      name,
      preset: 'private_chat',
      invite: others.map((each) => each.userId),
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ],
    });
    await allowCalls(ann, id);
    await others.reduce((done, each) => done.then(() => each.join(id)), Promise.resolve());
    return id;
  };
  const roomId = await encryptedRoom('Members corner', [ben, cleo]);

  sessions.push(
    ...(await Promise.all(people.map((person, index) => signIn(index, person.userId))))
  );
  const [one, two, three, four] = sessions;

  const memberships = async (room, who) =>
    (await ann.get(`/rooms/${encodeURIComponent(room)}/state`)).filter(
      (each) =>
        each.type === MEMBER &&
        each.state_key.startsWith(`_${who.userId}_`) &&
        Object.keys(each.content ?? {}).length > 0
    );
  const goTo = ({ page }, room) =>
    page.evaluate((id) => {
      window.location.hash = `#/home/${encodeURIComponent(id)}/`;
    }, room);
  const callButton = ({ page }) => page.getByTestId('room-call');
  const labeled = (session, label) =>
    eventually(
      async () => (await callButton(session).getAttribute('aria-label', PATIENCE)) === label,
      { ...PATIENCE, every: 50 }
    );
  const hangUp = async (session, room, who) => {
    await session.page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
    await eventually(async () => (await memberships(room, who)).length === 0, PATIENCE);
    await session.page
      .locator('iframe[title="Call Embed"]')
      .waitFor({ state: 'detached', ...PATIENCE });
  };

  await Promise.all([one, two, three].map((session) => goTo(session, roomId)));
  await Promise.all([one, two, three].map((session) => callButton(session).waitFor(PATIENCE)));

  if (settleMs > 0) {
    await callButton(one).click(PATIENCE);
    await Promise.all(
      [two, three].map(async (session) => {
        await labeled(session, 'Join Call');
        await callButton(session).click();
      })
    );
    await pause(settleMs);
    await hangUp(three, roomId, cleo);
    await hangUp(two, roomId, ben);
    await hangUp(one, roomId, ann);
    await pause(3_000);
  }
  // Two people: each hears and sees the other.
  step = 'the first starts the call';
  await callButton(one).click(PATIENCE);
  await eventually(async () => (await memberships(roomId, ann)).length === 1, PATIENCE);
  step = 'the second joins it';
  await labeled(two, 'Join Call');
  let clicked = Date.now();
  await callButton(two).click();
  const pair = await Promise.all([hears(one), hears(two)]);
  results.two = {
    secondHeard: seconds(pair[0].heard - clicked),
    secondSeen: seconds(pair[0].seen - clicked),
    firstHeard: seconds(pair[1].heard - clicked),
    firstSeen: seconds(pair[1].seen - clicked),
  };

  // A third, in the room already, joins during the call.
  step = 'a third joins it';
  let before = await Promise.all([known(one), known(two)]);
  // What the first two hear and see of each other, to tell it from the third.
  const ofTheOther = await Promise.all([heardTracks(one), heardTracks(two)]);
  await labeled(three, 'Join Call');
  clicked = Date.now();
  await callButton(three).click();
  const third = await Promise.all([
    hears(one, 1, before[0]),
    hears(two, 1, before[1]),
    hears(three, 2),
  ]);
  results.third = {
    heardByFirst: seconds(third[0].heard - clicked),
    heardBySecond: seconds(third[1].heard - clicked),
    hearsBoth: seconds(third[2].heard - clicked),
    seesBoth: seconds(third[2].seen - clicked),
  };

  // It is removed from the room during the call. The others make new keys,
  // none of which goes to it, and hear each other without a break.
  step = 'the third is removed from the room';
  await pause(12_000);
  const calm = Date.now();
  // The key each uses, not the highest it ever had: an earlier call counts too.
  const lastIndex = async (session) => (await askedOf(session)).pop()?.index;
  const indexBefore = await Promise.all([lastIndex(one), lastIndex(two)]);
  await ann.post(`/rooms/${encodeURIComponent(roomId)}/kick`, { user_id: cleo.userId });
  const removed = Date.now();
  await three.page
    .locator('iframe[title="Call Embed"]')
    .waitFor({ state: 'detached', ...PATIENCE });
  results.removed = { callEndedAfter: seconds(Date.now() - removed) };
  const renewed = await Promise.all(
    [
      [one, ben],
      [two, ann],
    ].map(([session, other], side) =>
      eventually(
        async () =>
          (
            await askedOf(session)
          ).find(
            ({ at, user, index }) =>
              at >= removed && user === other.userId && index !== indexBefore[side]
          ),
        PATIENCE
      ).catch(() => {
        throw new Error(`account ${session.index} made no new key after the removal`);
      })
    )
  );
  results.removed.newKeysAfter = renewed.map(({ at }) => seconds(at - removed));
  await pause(12_000);
  const gaps = await Promise.all(
    [one, two].map(async (session, side) => {
      const all = (await kept(session, 'samples')) ?? [];
      return {
        before: longestGap(all, ofTheOther[side], calm - 10_000, calm),
        after: longestGap(all, ofTheOther[side], removed, removed + 12_000),
      };
    })
  );
  results.removed.longestGapMs = gaps;
  results.removed.memberLists = proxies
    .slice(0, 2)
    .map((proxy) => proxy.membersRequests.filter(({ at }) => at >= removed).length);
  gaps.forEach(({ after }, side) => {
    assert.ok(after.audio.tracks === 1 && after.video.tracks === 1, `side ${side} lost the other`);
    assert.ok(after.audio.ms < 2_500, `side ${side} heard nothing for ${after.audio.ms} ms`);
    assert.ok(after.video.ms < 2_000, `side ${side} saw nothing for ${after.video.ms} ms`);
  });

  // Someone joins the room and at once its call.
  results.newcomer = [];
  proxies.forEach((proxy) => proxy.delayMembers(delayMs));
  for (let round = 1; round <= rounds; round += 1) {
    /* eslint-disable no-await-in-loop */
    step = `someone comes to the room and the call, round ${round}`;
    await ann.invite(roomId, dan.userId);
    await goTo(four, roomId);
    const join = four.page
      .getByTestId('room-card')
      .getByRole('button', { name: 'Join', exact: true });
    await join.waitFor(PATIENCE);
    before = await Promise.all([known(one), known(two)]);
    const asked = proxies.map((proxy) => proxy.membersRequests.length);
    const came = Date.now();
    await join.click();
    await labeled(four, 'Join Call');
    clicked = Date.now();
    await callButton(four).click();
    const heard = await Promise.all([
      hears(one, 1, before[0]),
      hears(two, 1, before[1]),
      hears(four, 2),
    ]);
    results.newcomer.push({
      roomToCall: seconds(clicked - came),
      heardByFirst: seconds(heard[0].heard - clicked),
      seenByFirst: seconds(heard[0].seen - clicked),
      heardBySecond: seconds(heard[1].heard - clicked),
      seenBySecond: seconds(heard[1].seen - clicked),
      hearsBoth: seconds(heard[2].heard - clicked),
      seesBoth: seconds(heard[2].seen - clicked),
      memberLists: proxies.map((proxy, index) => proxy.membersRequests.length - asked[index]),
    });
    await hangUp(four, roomId, dan);
    const left = proxies.map((proxy) => proxy.membersRequests.length);
    await dan.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {});
    await pause(5_000);
    results.newcomer[round - 1].listsAtLeave = proxies
      .slice(0, 2)
      .map((proxy, index) => proxy.membersRequests.length - left[index]);
    /* eslint-enable no-await-in-loop */
  }

  proxies.forEach((proxy) => proxy.delayMembers(0));
  results.newcomer.forEach(({ memberLists, listsAtLeave }) => {
    assert.deepEqual(memberLists.slice(0, 2), [0, 0], 'someone who came cost a member list');
    assert.deepEqual(listsAtLeave, [0, 0], 'someone who left cost a member list');
  });

  // The same while the member list is turned down: the first two make new keys
  // for the one who came, and hear each other without a break.
  step = 'someone comes while the member list is refused';
  await ann.invite(roomId, dan.userId);
  await goTo(four, roomId);
  const joinAgain = four.page
    .getByTestId('room-card')
    .getByRole('button', { name: 'Join', exact: true });
  await joinAgain.waitFor(PATIENCE);
  await pause(10_000);
  before = await Promise.all([known(one), known(two)]);
  const indexesBefore = await Promise.all([lastIndex(one), lastIndex(two)]);
  proxies.forEach((proxy) => proxy.limitMembers(refusedMs, 5_000));
  const refusedAt = Date.now();
  await joinAgain.click();
  await labeled(four, 'Join Call');
  clicked = Date.now();
  await callButton(four).click();
  const heardWhile = await hears(four, 2);
  await pause(Math.max(0, refusedAt + refusedMs - Date.now()));
  const indexesAfter = await Promise.all([lastIndex(one), lastIndex(two)]);
  const unbroken = await Promise.all(
    [one, two].map(async (session, side) =>
      longestGap(
        (await kept(session, 'samples')) ?? [],
        ofTheOther[side],
        refusedAt,
        refusedAt + refusedMs
      )
    )
  );
  results.refused = {
    newcomerHearsBoth: seconds(heardWhile.heard - clicked),
    newKeys: indexesAfter.map((index, side) => index !== indexesBefore[side]),
    longestGapMs: unbroken,
    memberLists: proxies.map(
      (proxy) => proxy.membersRequests.filter(({ at }) => at >= refusedAt).length
    ),
  };
  assert.deepEqual(results.refused.newKeys, [true, true], 'no new key for the one who came');
  unbroken.forEach(({ audio, video }, side) => {
    assert.ok(audio.tracks === 1 && video.tracks === 1, `side ${side} lost the other`);
    assert.ok(audio.ms < 2_500, `side ${side} heard nothing for ${audio.ms} ms`);
    assert.ok(video.ms < 2_000, `side ${side} saw nothing for ${video.ms} ms`);
  });
  const heardAfter = await Promise.all([hears(one, 1, before[0]), hears(two, 1, before[1])]);
  results.refused.newcomerHeard = heardAfter.map(({ heard }) => seconds(heard - clicked));
  await hangUp(four, roomId, dan);

  step = 'nothing goes to the one removed';
  // From the removal on, nothing encrypted went to the one removed, and
  // Element Call asked for none.
  const late = proxies.flatMap((proxy, index) =>
    proxy.toDevice
      .filter(({ at, users }) => at > removed && users.includes(cleo.userId))
      .map(({ at }) => `account ${index}, ${at - removed} ms after`)
  );
  assert.deepEqual(late, [], 'the one removed was sent something encrypted');
  const askedLate = (await Promise.all([askedOf(one), askedOf(two)]))
    .flat()
    .filter(({ at, user }) => at > removed + 1_000 && user === cleo.userId);
  assert.equal(askedLate.length, 0, 'a key was asked for the one removed');
  results.removed.laterMessages = late.length;
  results.removed.keysToOthers = proxies
    .slice(0, 2)
    .map((proxy) => proxy.toDevice.filter(({ at }) => at > removed).length);
  step = 'the first two leave the call';
  await hangUp(one, roomId, ann);
  await hangUp(two, roomId, ben);

  // A call in a new room while the homeserver turns the member list down.
  step = 'a call starts in a new room while the member list is refused';
  proxies.forEach((proxy) => proxy.limitMembers(limitMs, 5_000));
  const limitedAt = Date.now();
  const limitedRoom = await encryptedRoom('Limited corner', [ben]);
  await Promise.all([one, two].map((session) => goTo(session, limitedRoom)));
  // The last room's call button is there until the new room is.
  await Promise.all(
    [one, two].map(({ page }) =>
      page.getByTestId('room-title').filter({ hasText: 'Limited corner' }).waitFor(PATIENCE)
    )
  );
  await callButton(one).click(PATIENCE);
  await eventually(async () => (await memberships(limitedRoom, ann)).length === 1, PATIENCE);
  step = 'the second joins that call';
  await labeled(two, 'Join Call');
  clicked = Date.now();
  await callButton(two).click();
  const texts = [];
  let last = '';
  const watching = setInterval(async () => {
    const said = await Promise.all(
      [one, two].map(({ page }) =>
        callFrame(page)
          ?.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 200))
          .catch(() => '')
      )
    );
    const now = said.join(' // ');
    if (now === last) return;
    last = now;
    texts.push(`${seconds(Date.now() - clicked)} s: ${now}`);
  }, 500);
  if (shots) {
    await pause(8_000);
    await Promise.all(
      [one, two].map(({ page, index }) =>
        page.screenshot({ path: `${shots}/limited-${index}.png` }).catch(() => undefined)
      )
    );
  }
  try {
    const limited = await Promise.all([
      hears(one, 1, undefined, limitMs + 60_000),
      hears(two, 1, undefined, limitMs + 60_000),
    ]);
    results.limited = {
      endedAfter: seconds(limitedAt + limitMs - clicked),
      heardByFirst: seconds(limited[0].heard - clicked),
      seenByFirst: seconds(limited[0].seen - clicked),
      heardBySecond: seconds(limited[1].heard - clicked),
      seenBySecond: seconds(limited[1].seen - clicked),
    };
  } finally {
    clearInterval(watching);
    results.limitedRequests = proxies.slice(0, 2).map((proxy) =>
      proxy.membersRequests
        .filter(({ at }) => at >= limitedAt)
        .map(({ at, limited }) => `${seconds(at - clicked)}${limited ? ' refused' : ''}`)
        .join(' ')
    );
    results.limitedTexts = texts;
  }
  step = 'the end of that call';
  await hangUp(one, limitedRoom, ann);
  await hangUp(two, limitedRoom, ben);

  // Someone signs in anew while a call runs in one of their rooms. Others wrote
  // there since, so that the sync need not say who the one in the call is.
  step = 'someone signs in anew while a call runs';
  await four.page.context().close();
  const laterRoom = await encryptedRoom('Later corner', [ben, dan]);
  await goTo(one, laterRoom);
  await one.page.getByTestId('room-title').filter({ hasText: 'Later corner' }).waitFor(PATIENCE);
  await callButton(one).click(PATIENCE);
  await eventually(async () => (await memberships(laterRoom, ann)).length === 1, PATIENCE);
  for (let index = 1; index <= 30; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await ben.send(laterRoom, `Since then ${index}`);
  }
  const signedInAt = Date.now();
  const anew = await signIn(3, dan.userId);
  sessions[3] = anew;
  const shownAt = Date.now();
  await anew.page
    .locator(`[data-room-id="${laterRoom}"]`)
    .filter({ hasText: '1 Live' })
    .waitFor(PATIENCE);
  results.signedIn = { listShowsCall: seconds(Date.now() - shownAt) };
  await goTo(anew, laterRoom);
  await labeled(anew, 'Join Call');
  clicked = Date.now();
  await callButton(anew).click();
  const joined = await hears(anew);
  results.signedIn.hears = seconds(joined.heard - clicked);
  const asksForCaller = proxies[3].passed.filter(
    ({ at, method, path }) =>
      at >= signedInAt &&
      method === 'GET' &&
      decodeURIComponent(path).endsWith(`/rooms/${laterRoom}/state/m.room.member/${ann.userId}`)
  ).length;
  results.signedIn.asksForCaller = asksForCaller;
  assert.ok(asksForCaller <= 1, `the one in the call was asked for ${asksForCaller} times`);
  await hangUp(anew, laterRoom, dan);
  await hangUp(one, laterRoom, ann);
  assert.deepEqual(errors, []);
};

const sessions = [];
try {
  await run(sessions);
  console.log(report(scrub, results));
} catch (error) {
  await Promise.all(
    sessions.map(async ({ page, lines, index }) => {
      const text = await page.evaluate(() => document.body.innerText).catch(() => '');
      const inCall = await callFrame(page)
        ?.evaluate(() => document.body.innerText)
        .catch(() => '');
      console.error(scrub(`PAGE ${index} ${page.url()}: ${text}`).slice(0, 900));
      console.error(scrub(`CALL ${index}: ${inCall}`).slice(0, 500));
      const asked = (await askedOf({ page }).catch(() => undefined)) ?? [];
      const sent = proxies[index].toDevice;
      console.error(`KEYS ${index}: asked for ${asked.length}, ${sent.length} to-device sends`);
      const requests = proxies[index].passed
        .concat(
          proxies[index].membersRequests
            .filter(({ limited }) => limited)
            .map(({ at }) => ({ at, status: 'refused' }))
        )
        .sort((a, b) => a.at - b.at)
        .slice(-25)
        .map(({ at, method = 'GET', path = '/members', status = 'no answer', took }) =>
          [`${seconds(at - Date.now())} s`, method, path, status, took].join(' ')
        );
      console.error(scrub(`REQUESTS ${index}:\n${requests.join('\n')}`));
      const trouble = lines.filter((line) => /^(error|warning)/.test(line));
      console.error(scrub(`TROUBLE ${index}: ${trouble.slice(-15).join(' | ')}`));
      if (shots) {
        await page.screenshot({ path: `${shots}/failed-${index}.png` }).catch(() => undefined);
      }
    })
  );
  console.error(scrub(`FAILED while ${step}: ${error?.stack ?? error}`));
  console.error(`REACHED:\n${report(scrub, results)}`);
  process.exitCode = 1;
} finally {
  proxies.forEach((proxy) => proxy.close());
  await Promise.race([browser.close(), pause(10_000)]);
  process.exit(process.exitCode ?? 0);
}
