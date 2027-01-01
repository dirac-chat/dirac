// The browsers of the call experiment's test, each a participant with a
// profile of its own: Dirac's web client (PEER=dirac) or an unmodified
// Element Web (PEER=element), at PEER_URL. Run by itself, this file checks the
// test's own measure without a phone: two of them, who must decode each other.
// MEDIA_HOSTS names the media server's address where that is another machine's, SIGNAL_LEVEL how
// loud the browsers' tones are (0.24 of 1 without it), SLOW how many times longer they may take.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { keepBrowserLog } from '../support/browserLog.mjs';
import { ownHosts } from '../support/ownHosts.mjs';
import { playedLate } from '../support/playedLate.mjs';
import { hasVoice, packetsIn } from '../support/soundPackets.mjs';
import { allowCalls, device, goOnUnverified, keepLinkPreviewsOff } from '../support/homeserver.mjs';
import { ElementPeer } from './element.mjs';
import { sendsPictures } from './portraits.mjs';
import { SIGNALS, testSignals } from './signals.mjs';

/* eslint-disable no-await-in-loop, no-restricted-syntax */

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const peerKind = process.env.PEER ?? 'dirac';
const peerUrl = process.env.PEER_URL ?? 'http://127.0.0.1:8096';
const PATIENCE = { timeout: 60_000 * Number(process.env.SLOW ?? 1) };
ownHosts.push(...(process.env.MEDIA_HOSTS ?? '').split(',').filter(Boolean));

/** Runs in the page: keeps its connections, for what they say of the pictures that come in. */
const keepConnections = () => {
  const made = [];
  const { RTCPeerConnection: Real } = window;
  window.RTCPeerConnection = class extends Real {
    constructor(...args) {
      super(...args);
      made.push(this);
    }
  };
  /** @type {any} */ (window).__outgoing = async () => {
    // One that is closed may refuse, and the others still count.
    const all = await Promise.all(
      made.map(async (one) => [one, [...(await one.getStats().catch(() => new Map())).values()]])
    );
    return all.map(([one, stats]) => ({
      state: one.connectionState,
      signaling: one.signalingState,
      sends: stats
        .filter(({ type }) => type === 'outbound-rtp')
        .map(
          ({ kind, packetsSent, active }) =>
            `${kind} ${packetsSent}${active === false ? ' off' : ''}`
        ),
      streams: stats.filter(({ type }) => type === 'outbound-rtp').map(({ ssrc }) => ssrc),
    }));
  };
  // What the receiver of somebody's sound says, five times a second once it is asked for.
  let samples;
  const look = async () => {
    const receivers = made
      .filter((one) => one.connectionState === 'connected')
      .flatMap((one) => one.getReceivers())
      .filter(({ track }) => track?.kind === 'audio' && track.readyState === 'live');
    const all = await Promise.all(
      receivers.map(async (one) => {
        const at = Date.now();
        const [heard] = one.getSynchronizationSources();
        const stats = [...(await one.getStats().catch(() => new Map())).values()];
        const buffer = stats.find(({ type }) => type === 'inbound-rtp');
        if (!heard && !buffer) return [];
        return {
          at,
          source: heard?.source ?? buffer.ssrc,
          rtp: heard?.rtpTimestamp,
          played: heard?.timestamp,
          delay: buffer?.jitterBufferDelay,
          count: buffer?.jitterBufferEmittedCount,
        };
      })
    );
    samples.push(...all.flat());
  };
  /** @type {any} */ (window).__playing = (anew) => {
    if (!samples) setInterval(() => look().catch(() => {}), 200);
    if (anew || !samples) samples = [];
    return samples;
  };
  // Of each sound that comes in: how much of it there was, which in silence does not grow.
  /** @type {any} */ (window).__sounds = async () => {
    const all = await Promise.all(
      made
        .filter((one) => one.connectionState !== 'closed')
        .map(async (one) => [...(await one.getStats().catch(() => new Map())).values()])
    );
    return all
      .flat()
      .filter(({ type, kind }) => type === 'inbound-rtp' && kind === 'audio')
      .map((one) => ({
        id: one.ssrc,
        packets: one.packetsReceived,
        energy: one.totalAudioEnergy ?? 0,
      }));
  };
  /** @type {any} */ (window).__incoming = async () => {
    const all = await Promise.all(
      made.filter((one) => one.connectionState !== 'closed').map((one) => one.getStats())
    );
    return all
      .flatMap((stats) => [...stats.values()])
      .filter(({ type, kind }) => type === 'inbound-rtp' && kind === 'video')
      .map((one) => ({
        id: one.ssrc,
        packets: one.packetsReceived,
        lost: one.packetsLost,
        frames: one.framesReceived,
        decoded: one.framesDecoded,
        keys: one.keyFramesDecoded,
        asked: one.pliCount,
        size: `${one.frameWidth}x${one.frameHeight}`,
      }));
  };
};

/** Dirac's web client as the other side. */
class DiracPeer {
  constructor(page, { at }) {
    this.page = page;
    this.at = at;
  }

  static async prepare(context, userId, video) {
    const slow = Number(process.env.SLOW ?? 1);
    // The client gives up a call that is not there after 30 s (`CONNECT_TIMEOUT_MS`), and one whose
    // frame has not come up after 15 s (`COME_UP_MS`). The browser's log has how long that took. In
    // the frame itself 15 s are LiveKit's, for its connections, and stay.
    if (slow > 1) {
      await context.addInitScript((times) => {
        const set = window.setTimeout.bind(window);
        const long = window === window.top ? [15_000, 30_000] : [30_000];
        const patient = (act, ms, ...given) =>
          set(act, long.includes(ms) ? ms * times : ms, ...given);
        window.setTimeout = /** @type {any} */ (patient);
      }, slow);
    }
    await context.addInitScript(
      ([key, value]) => window.localStorage.setItem(key, value),
      [`callPreferences${userId}`, JSON.stringify({ microphone: true, video, sound: true })]
    );
  }

  async signIn({ user, password }) {
    const { page } = this;
    await keepLinkPreviewsOff(page);
    await goOnUnverified(page);
    // That the device is verified after all comes up whenever it likes, over everything.
    await page.addLocatorHandler(page.getByText('Device Verified', { exact: true }), () =>
      page.getByRole('button', { name: 'Done', exact: true }).first().click({ timeout: 10_000 })
    );
    await page.goto(`${peerUrl}/#/login/${encodeURIComponent(this.at)}/`);
    await page.locator('input[name="usernameInput"]').fill(user);
    await page.locator('input[name="passwordInput"]').fill(password);
    // Its older versions say Login.
    await page.getByRole('button', { name: /^(Sign In|Login)$/ }).click(PATIENCE);
    await page.waitForURL((url) => !url.hash.startsWith('#/login'), PATIENCE);
  }

  async open(room, list = 'home') {
    await this.page.evaluate(
      ([id, under]) => {
        window.location.hash = `#/${under}/${encodeURIComponent(id)}/`;
      },
      [room, list]
    );
    await this.page.getByTestId('room-call').waitFor(PATIENCE);
  }

  /** Joins; when the last press for it was. */
  async join() {
    // A call that was cut off says so in the place of the button, until that is closed.
    const call = this.page.getByTestId('room-call');
    const lost = this.page.getByRole('button', { name: 'Reconnect', exact: true });
    await call.or(lost).first().waitFor(PATIENCE);
    if ((await call.count()) === 0) await this.press('Close');
    const at = Date.now();
    await call.click(PATIENCE);
    return at;
  }

  /** Whether it is out of the call again without having been told to leave. */
  async gaveUp() {
    return (await this.page.getByRole('button', { name: 'End', exact: true }).count()) === 0;
  }

  async leave() {
    await this.page.getByRole('button', { name: 'End', exact: true }).first().click(PATIENCE);
    await this.page
      .locator('iframe[title="Call Embed"]')
      .waitFor({ state: 'detached', ...PATIENCE });
  }

  get frame() {
    return this.page.frameLocator('iframe[title="Call Embed"]');
  }

  async press(name) {
    await this.page.getByRole('button', { name, exact: true }).first().click(PATIENCE);
  }

  /** Opens Element Call's reactions. */
  async reactions() {
    await this.press('Call options');
    await this.press('Reactions');
  }

  /** Raises the hand, or lowers it. */
  async hand() {
    await this.reactions();
    await this.frame.getByRole('button', { name: /^(Raise|Lower) hand/ }).click(PATIENCE);
  }

  /** How many hands are up in the call's tiles. */
  hands() {
    return this.frame.getByTestId('videoTile').filter({ hasText: /✋|🖐/ }).count();
  }

  async react(emoji) {
    await this.reactions();
    await this.frame.getByRole('button').filter({ hasText: emoji }).first().click(PATIENCE);
  }

  /** Whether somebody's tile shows this reaction now. */
  async reacts(emoji) {
    return (await this.frame.getByTestId('videoTile').filter({ hasText: emoji }).count()) > 0;
  }

  mute() {
    return this.press(/^(Mute|Turn Off) Microphone$/);
  }

  /** Shares the screen, or stops. */
  async share() {
    await this.page
      .getByRole('button', {
        name: /^(Share Screen|Stop Sharing Screen|(Start|Stop) Screenshare)$/,
      })
      .first()
      .click(PATIENCE);
  }

  /** The fewest frames any picture of the call has drawn in `ms`. */
  async frames(ms) {
    const drawn = () =>
      this.frame
        .locator('video')
        .evaluateAll((all) =>
          all
            .filter((one) => one.videoWidth > 0)
            .map((one) => one.getVideoPlaybackQuality().totalVideoFrames)
        );
    const before = await drawn();
    await this.page.waitForTimeout(ms);
    const after = await drawn();
    return Math.min(...after.map((count, index) => count - (before[index] ?? 0)));
  }

  /** The card of a call that rings here. */
  get ring() {
    return this.page.getByRole('alertdialog', { name: /^Call from / });
  }

  /** Presses Decline, Voice or Video on it. */
  async answer(how) {
    await this.ring.getByRole('button', { name: how, exact: true }).click(PATIENCE);
  }

  /** How many others the call shows. */
  async others() {
    const tiles = this.page.frameLocator('iframe[title="Call Embed"]').getByTestId('videoTile');
    return Math.max(0, (await tiles.count()) - 1);
  }
}

const Peer = peerKind === 'element' ? ElementPeer : DiracPeer;

/**
 * A room of `owner` with `others`, whose members may join its calls: encrypted, unless `plain`;
 * their direct chat, if `direct`.
 */
export const callRoom = async (
  owner,
  others,
  { plain = false, direct = false, preset = direct ? 'trusted_private_chat' : 'private_chat' } = {}
) => {
  const room = await owner.createRoom({
    ...(direct ? { is_direct: true } : { name: 'Workshop' }),
    preset,
    invite: others.map(({ userId }) => userId),
    initial_state: plain
      ? []
      : [
          {
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          },
        ],
  });
  await allowCalls(owner, room);
  for (const each of others) await each.join(room);
  if (direct) {
    const everybody = [owner, ...others];
    for (const each of everybody) {
      const rest = everybody.filter((one) => one !== each).map(({ userId }) => [userId, [room]]);
      await each.setAccountData('m.direct', Object.fromEntries(rest));
    }
  }
  return room;
};

export const peerMaker = async (chromium) => {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
  /**
   * A participant that sends the signal `name`, signed in to `account` of the homeserver
   * `at`; or the pictures that `sends` gives (`portraits.mjs`), the camera only if it is on.
   */
  const makePeer = async (
    name,
    account,
    userId,
    { at = homeserver, sends = undefined, camera = true } = {}
  ) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone', 'camera'],
      serviceWorkers: 'block',
    });
    if (peerKind === 'dirac') {
      await context.route(
        (url) => url.pathname === '/config.json',
        (route) =>
          route.fulfill({
            json: {
              defaultHomeserver: 0,
              homeserverList: [at],
              allowCustomHomeservers: false,
              hashRouter: { enabled: true, basename: '/' },
            },
          })
      );
    }
    if (peerKind === 'element' && at !== homeserver) {
      // Its one homeserver is the one its configuration names.
      await context.route(
        (url) => /^\/config.*\.json$/.test(url.pathname),
        async (route) => {
          const answer = await route.fetch();
          // It asks for one of its host's first, which there may not be.
          if (!answer.ok()) {
            await route.fulfill({ response: answer });
            return;
          }
          const config = JSON.parse((await answer.text()).replaceAll(homeserver, at));
          config.default_server_config['m.homeserver'].server_name = userId.replace(/^[^:]*:/, '');
          await route.fulfill({ json: config });
        }
      );
    }
    await Peer.prepare(context, userId, camera);
    await context.addInitScript(keepConnections);
    if (sends) await context.addInitScript(sendsPictures, sends);
    else
      await context.addInitScript(testSignals, {
        own: name,
        signals: SIGNALS,
        ...(process.env.SIGNAL_LEVEL && { level: Number(process.env.SIGNAL_LEVEL) }),
      });
    const page = await context.newPage();
    const { SHOTS: logs } = process.env;
    const stillOpen = logs
      ? await keepBrowserLog(page, `${logs}/browser-${name}-${process.pid}.log`)
      : () => {};
    const peer = new Peer(page, { url: peerUrl, at });
    await peer.signIn(account).catch(async (error) => {
      const { SHOTS: shots } = process.env;
      if (shots) await page.screenshot({ path: `${shots}/${name}-sign-in.png` }).catch(() => {});
      throw error;
    });
    return Object.assign(peer, {
      name,
      /** Has its log say which requests have no answer yet. */
      stillOpen,
      /** What its connections count of each picture that comes in. */
      incoming: async () => {
        const all = await Promise.all(
          page
            .frames()
            .map((frame) =>
              frame.evaluate(() => /** @type {any} */ (window).__incoming?.() ?? []).catch(() => [])
            )
        );
        return all.flat();
      },
      /** How much sound came in with each of its connections. */
      sounds: async () => {
        const all = await Promise.all(
          page
            .frames()
            .map((frame) =>
              frame.evaluate(() => /** @type {any} */ (window).__sounds?.() ?? []).catch(() => [])
            )
        );
        return all.flat();
      },
      /** Its connections, and how many packets of what they have sent. */
      outgoing: async () => {
        const all = await Promise.all(
          page
            .frames()
            .map((frame) =>
              frame.evaluate(() => /** @type {any} */ (window).__outgoing?.() ?? []).catch(() => [])
            )
        );
        return all.flat();
      },
      /** How its receiver of the other's sound fares since this was last asked `anew`. */
      playing: async (anew = false) => {
        const all = await Promise.all(
          page
            .frames()
            .map((frame) =>
              frame
                .evaluate((from) => /** @type {any} */ (window).__playing?.(from) ?? [], anew)
                .catch(() => [])
            )
        );
        return all.flat().sort((a, b) => a.at - b.at);
      },
      decoded: async () => {
        const all = {};
        const found = await Promise.all(
          page
            .frames()
            .map((frame) =>
              frame.evaluate(() => /** @type {any} */ (window).__decoded ?? {}).catch(() => ({}))
            )
        );
        found.forEach((each) =>
          Object.entries(each).forEach(([what, times]) => {
            all[what] = [...(all[what] ?? []), ...times];
          })
        );
        return all;
      },
    });
  };
  return { browser, makePeer };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { chromium } = await import('playwright-core');
  const pause = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
  const [ann, ben] = await Promise.all(
    accounts.slice(0, 2).map((each) => device(homeserver, each))
  );
  const room = await callRoom(ann, [ben]);
  const { browser, makePeer } = await peerMaker(chromium);
  const [first, second] = await Promise.all([
    makePeer('first', accounts[0], ann.userId),
    makePeer('second', accounts[1], ben.userId),
  ]);
  await Promise.all([first.open(room), second.open(room)]);
  await pause(3_000);
  await first.join();
  await pause(6_000);
  console.log(`first alone in the call sends ${JSON.stringify(await first.outgoing())}`);
  const from = await second.join();
  await pause(8_000);
  let passed = true;
  for (const [by, of] of [
    [first, second],
    [second, first],
  ]) {
    const decoded = await by.decoded();
    const { tone, color } = SIGNALS[of.name];
    const [sound, picture] = [`tone:${tone}`, `picture:${color}`].map(
      (what) => (decoded[what] ?? []).find((at) => at > from) - from
    );
    passed &&= sound < 8_000 && picture < 8_000;
    console.log(
      `${by.name} decodes ${
        of.name
      }: sound ${sound} ms, picture ${picture} ms, others ${await by.others()}`
    );
    await by.playing(true);
    await pause(3_000);
    const samples = await by.playing();
    const told = playedLate(samples);
    // When the media server sent on what is played, if it was watched (SOUND_LOG).
    const packets = process.env.SOUND_LOG
      ? packetsIn(readFileSync(process.env.SOUND_LOG, 'utf8'))
      : [];
    const since = samples.map(({ at, source, rtp }) => {
      const left = packets.findLast(
        (one) => one.way === 'out' && one.source === source && one.rtp === rtp
      );
      return left && Math.round(at - left.at);
    });
    console.log(
      `${
        by.name
      } plays so many ms late, so many it waited there, and so many since the server sent it: ${told
        .map(({ late, waited }, i) => `${late} ${waited} ${since[i]}`)
        .join(', ')}`
    );
    const came = packets.filter(({ way, at }) => way === 'in' && at > Date.now() - 6_000);
    [...new Set(came.map(({ source }) => source))].forEach((source) => {
      const all = came.filter((one) => one.source === source);
      console.log(
        `a sound that came to the server, has a voice: ${hasVoice(all)}, last ${all
          .slice(-30)
          .map(({ bytes }) => bytes)
          .join(' ')}`
      );
    });
  }
  await second.leave();
  await browser.close();
  process.exit(passed ? 0 : 1);
}
