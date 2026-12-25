// What sending a call's media through a Dirac server's TURN relay costs in
// delay: the same call between two accounts, each on a Dirac server of its
// own (on this machine, with its relay beside it), made in turn with calls
// `direct` and `relay`, CALL_LATENCY_RUNS times each (3 by default). For
// each end it reads the WebRTC stats of Element Call's frame: the round-trip
// time of the selected candidate pair (ICE consent checks, browser to SFU,
// through the relay when there is one) and of RTCP (the media path, the SFU
// included), the jitter and loss of the audio and video it receives, and the
// time from the second person's join to the first audio packet each end
// receives. It prints each run and the medians, and fails only when a call
// does not connect or its media took another route than its mode (through
// the end's own relay with calls `relay`, never through it with `direct`):
// it measures, it does not judge.
//
// It needs DIRAC_SERVER_BIN, DIRAC_SERVER_WEB, DIRAC_TEST_HOMESERVER, two
// DIRAC_TEST_ACCOUNTS and DIRAC_TEST_RTC_FOCUS (a JWT service of a LiveKit
// SFU, which the test reaches on a private address, so the relay is allowed
// private ones). CALL_LATENCY_SECONDS is how long each call is sampled (20),
// CALL_LATENCY_PORT the first of the servers' ports (8621), and
// CALL_LATENCY_TURN_PORT the first of their relays' UDP ports (34791).
// LATENCY_REPORT names a file for the numbers as JSON. To put a network
// between the browsers and the servers, CALL_LATENCY_BROWSER_WS names a
// Playwright browser server elsewhere (launched with fake media, and with
// the servers' address treated as secure, which only Chromium's new headless
// mode honors: `channel: 'chromium'`) and CALL_LATENCY_HOST the address
// it reaches the servers by, which they then listen on with their relays,
// over plain HTTP.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import { allowCalls, device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
if (!homeserver || accounts.length < 2 || !binary || !focus) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and two DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const runs = Number(process.env.CALL_LATENCY_RUNS ?? 3);
const seconds = Number(process.env.CALL_LATENCY_SECONDS ?? 20);
const port = Number(process.env.CALL_LATENCY_PORT ?? 8621);
const turnPort = Number(process.env.CALL_LATENCY_TURN_PORT ?? 34791);
const host = process.env.CALL_LATENCY_HOST;
const listenOn = host ? '0.0.0.0' : '127.0.0.1';
const PATIENCE = { timeout: 60_000 };

const rtc = await startRtcProxy({ homeserver, focus, port: 0, frontJwt: true });
const appHomeserver = `http://127.0.0.1:${rtc.port}`;
const browser = process.env.CALL_LATENCY_BROWSER_WS
  ? await chromium.connect(process.env.CALL_LATENCY_BROWSER_WS)
  : await chromium.launch({
      headless: true,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    });
/** The address the browsers open a server at. */
const pageBase = (server) => (host ? server.base.replace('127.0.0.1', host) : server.base);

/**
 * Keeps every peer connection of every frame, and in Element Call's frame
 * notes when the first audio packet arrives: `__diracPeers`,
 * `__diracFirstAudio`.
 */
const watchPeers = () => {
  const page = /** @type {any} */ (window);
  const Native = page.RTCPeerConnection;
  if (!Native) return;
  page.__diracPeers = [];
  class Kept extends Native {
    constructor(given) {
      super(given);
      page.__diracPeers.push(this);
    }
  }
  page.RTCPeerConnection = Kept;
  if (!window.location.pathname.includes('/element-call/')) return;
  const look = setInterval(async () => {
    const reports = await Promise.all(
      page.__diracPeers.map((peer) => peer.getStats().catch(() => new Map()))
    );
    const heard = reports.some((stats) =>
      [...stats.values()].some(
        (entry) =>
          entry.type === 'inbound-rtp' && entry.kind === 'audio' && entry.packetsReceived > 0
      )
    );
    if (heard) {
      page.__diracFirstAudio = Date.now();
      clearInterval(look);
    }
  }, 10);
};

const signIn = async (server, account, userId) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['microphone', 'camera'],
  });
  await context.route(
    (url) => url.pathname === '/config.json',
    (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [appHomeserver],
          allowCustomHomeservers: false,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  await context.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, value),
    [`callPreferences${userId}`, JSON.stringify({ microphone: true, video: true, sound: true })]
  );
  await context.addInitScript(watchPeers);
  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(`${userId}: ${error.message.split('\n')[0]}`));
  await keepLinkPreviewsOff(page);
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  await signInToServer(page, pageBase(server));
  await page.goto(`${pageBase(server)}/#/login/${encodeURIComponent(appHomeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(account.user);
  await page.locator('input[name="passwordInput"]').fill(account.password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return { context, page };
};

/** What went wrong in the pages, for a call that did not connect. */
const pageErrors = [];

const callFrame = (page) => page.frames().find((frame) => frame.url().includes('/element-call/'));

/** One sample of an end's stats. */
const sample = (page) =>
  callFrame(page)?.evaluate(async () => {
    const page = /** @type {any} */ (window);
    const all = await Promise.all(page.__diracPeers.map((peer) => peer.getStats()));
    const pairs = [];
    const rtcp = [];
    const inbound = [];
    all.forEach((stats) => {
      stats.forEach((entry) => {
        if (entry.type === 'transport' && entry.selectedCandidatePairId) {
          const pair = stats.get(entry.selectedCandidatePairId);
          const local = pair && stats.get(pair.localCandidateId);
          if (pair?.currentRoundTripTime !== undefined) {
            // Chrome may call a relayed candidate prflx: its relay
            // protocol and the TURN server's address say it is relayed.
            const relayed = local?.candidateType === 'relay' || Boolean(local?.relayProtocol);
            pairs.push({
              rtt: pair.currentRoundTripTime,
              local: local?.candidateType,
              turn: relayed ? local?.url ?? 'turn' : undefined,
            });
          }
        }
        if (entry.type === 'remote-inbound-rtp' && entry.roundTripTime !== undefined) {
          rtcp.push({ kind: entry.kind, rtt: entry.roundTripTime });
        }
        if (entry.type === 'inbound-rtp') {
          inbound.push({
            id: entry.id,
            kind: entry.kind,
            jitter: entry.jitter,
            received: entry.packetsReceived ?? 0,
            lost: entry.packetsLost ?? 0,
          });
        }
      });
    });
    return { at: Date.now(), pairs, rtcp, inbound, firstAudio: page.__diracFirstAudio };
  });

const median = (values) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const ms = (seconds) => (seconds === undefined ? undefined : seconds * 1000);

/** What an end's samples come to. */
const summarize = (samples, joinedAt) => {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const loss = (kind) => {
    let received = 0;
    let lost = 0;
    last.inbound
      .filter((entry) => entry.kind === kind)
      .forEach((entry) => {
        const before = first.inbound.find((each) => each.id === entry.id);
        received += entry.received - (before?.received ?? 0);
        lost += entry.lost - (before?.lost ?? 0);
      });
    return received + lost > 0 ? (100 * lost) / (received + lost) : undefined;
  };
  return {
    candidates: [
      ...new Set(samples.flatMap((s) => s.pairs.map((p) => `${p.local}${p.turn ? '/turn' : ''}`))),
    ].join(','),
    pairRttMs: median(samples.flatMap((s) => s.pairs.map((p) => ms(p.rtt)))),
    rtcpRttMs: median(samples.flatMap((s) => s.rtcp.map((r) => ms(r.rtt)))),
    audioJitterMs: median(
      samples.flatMap((s) => s.inbound.filter((i) => i.kind === 'audio').map((i) => ms(i.jitter)))
    ),
    videoJitterMs: median(
      samples.flatMap((s) => s.inbound.filter((i) => i.kind === 'video').map((i) => ms(i.jitter)))
    ),
    audioLossPct: loss('audio'),
    videoLossPct: loss('video'),
    firstAudioMs: last.firstAudio ? Math.max(0, last.firstAudio - joinedAt) : undefined,
    // Every sample, for the percentiles over all runs of a mode.
    raw: {
      pairRttMs: samples.flatMap((s) => s.pairs.map((p) => ms(p.rtt))),
      audioRtcpRttMs: samples.flatMap((s) =>
        s.rtcp.filter((r) => r.kind === 'audio').map((r) => ms(r.rtt))
      ),
      videoRtcpRttMs: samples.flatMap((s) =>
        s.rtcp.filter((r) => r.kind === 'video').map((r) => ms(r.rtt))
      ),
      audioJitterMs: samples.flatMap((s) =>
        s.inbound.filter((i) => i.kind === 'audio').map((i) => ms(i.jitter))
      ),
      videoJitterMs: samples.flatMap((s) =>
        s.inbound.filter((i) => i.kind === 'video').map((i) => ms(i.jitter))
      ),
    },
  };
};

/** The `p`th percentile (0 to 100) of `values`, by nearest rank. */
const percentile = (values, p) => {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};

const caller = await device(homeserver, accounts[0]);
const callee = await device(homeserver, accounts[1]);

/** Runs `wait`, naming `what` when it fails. */
const named = async (what, wait) => {
  try {
    return await wait();
  } catch (error) {
    throw new Error(`${what}: ${String(error?.message ?? error).split('\n')[0]}`);
  }
};

/** One call in `mode`; what each end measured. */
const measure = async (mode, run) => {
  const servers = [0, 1].map((index) =>
    diracServer({
      binary,
      web,
      port: port + index,
      env: {
        DIRAC_SERVER_CALLS: mode,
        DIRAC_SERVER_RELAY_PRIVATE: '1',
        DIRAC_SERVER_TURN_LISTEN: `${listenOn}:${turnPort + index}`,
        // Plain HTTP across the network: a test LAN with no proxy in front.
        ...(host
          ? { DIRAC_SERVER_LISTEN: `${listenOn}:${port + index}`, DIRAC_SERVER_ALLOW_HTTP: '1' }
          : {}),
      },
    })
  );
  const made = await Promise.all(servers);
  const sessions = [];
  try {
    await Promise.all(made.map((server) => server.start()));
    const roomId = await caller.createRoom({
      name: `Latency ${mode} ${run}`,
      preset: 'private_chat',
      invite: [callee.userId],
    });
    await allowCalls(caller, roomId);
    await callee.join(roomId);
    const [one, two] = await Promise.all([
      signIn(made[0], accounts[0], caller.userId),
      signIn(made[1], accounts[1], callee.userId),
    ]);
    sessions.push(one, two);
    await Promise.all(
      [one, two].map(async ({ page }) => {
        // Signed in once the app shows its home.
        await named('sign-in', () => page.waitForURL(/#\/home\//, PATIENCE));
        await page.evaluate((id) => {
          window.location.hash = `#/home/${encodeURIComponent(id)}/`;
        }, roomId);
        await named('the room', () => page.getByTestId('room-call').waitFor(PATIENCE));
      })
    );
    const button = (page) => page.getByTestId('room-call');
    await named('start', () => button(one.page).click(PATIENCE));
    await named('the call frame', () =>
      eventually(async () => callFrame(one.page) !== undefined, PATIENCE)
    );
    await named('the call seen by the second', () =>
      eventually(
        async () => (await button(two.page).getAttribute('aria-label')) === 'Join Call',
        PATIENCE
      ).catch(async (error) => {
        const state = await caller.get(`/rooms/${encodeURIComponent(roomId)}/state`);
        const members = state.filter(
          (each) =>
            each.type === 'org.matrix.msc3401.call.member' &&
            Object.keys(each.content ?? {}).length > 0
        ).length;
        const labels = await Promise.all(
          [one, two].map(({ page }) =>
            button(page)
              .getAttribute('aria-label')
              .catch(() => '?')
          )
        );
        const notices = await one.page
          .locator('iframe[title="Call Embed"]')
          .evaluate((frame) => frame.getAttribute('src')?.slice(0, 40))
          .catch(() => '?');
        throw new Error(
          `${error.message}; memberships ${members}, buttons ${labels.join(
            ' / '
          )}, frame ${notices}`
        );
      })
    );
    const joinedAt = Date.now();
    await named('join', () => button(two.page).click(PATIENCE));
    await named('first audio at both ends', () =>
      eventually(
        async () => {
          const [a, b] = await Promise.all([sample(one.page), sample(two.page)]);
          return a?.firstAudio && b?.firstAudio;
        },
        { timeout: 60_000, every: 200 }
      )
    );
    // Settled: the first seconds of a call ramp up its bitrate.
    await sleep(3000);
    const taken = [[], []];
    for (let i = 0; i <= seconds; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const both = await Promise.all([sample(one.page), sample(two.page)]);
      both.forEach((each, index) => each && taken[index].push(each));
      // eslint-disable-next-line no-await-in-loop
      await sleep(1000);
    }
    // The media went the way the mode says: through this end's own relay
    // with calls `relay`, and through no relay of the server's with `direct`.
    taken.forEach((samples, index) => {
      const own = `:${turnPort + index}`;
      const routes = new Set(
        samples.flatMap((s) => s.pairs.map((p) => (p.turn?.includes(own) ? 'relay' : 'direct')))
      );
      if (routes.size !== 1 || !routes.has(mode)) {
        throw new Error(
          `the ${index === 0 ? 'caller' : 'callee'}'s media went ${
            [...routes].join(' and ') || 'nowhere'
          } with calls ${mode}`
        );
      }
    });
    return taken.map((samples, index) => ({
      mode,
      run,
      end: index === 0 ? 'caller' : 'callee',
      ...summarize(samples, joinedAt),
    }));
  } finally {
    await Promise.all(sessions.map(({ context }) => context.close().catch(() => undefined)));
    await Promise.all(made.map((server) => server.remove()));
  }
};

const results = [];
const failures = [];
try {
  for (let run = 1; run <= runs; run += 1) {
    for (const mode of run % 2 ? ['direct', 'relay'] : ['relay', 'direct']) {
      try {
        // eslint-disable-next-line no-await-in-loop
        results.push(...(await measure(mode, run)));
      } catch (error) {
        failures.push(`${mode} run ${run}: ${String(error?.message ?? error).split('\n')[0]}`);
      }
    }
  }
} finally {
  await browser.close();
  rtc.close();
}

const fixed = (value, digits = 1) => (value === undefined ? '-' : value.toFixed(digits));
console.log(
  'mode    run end     candidates      pairRTT rtcpRTT aJitter vJitter aLoss% vLoss% 1stAudio'
);
results.forEach((r) =>
  console.log(
    [
      r.mode.padEnd(7),
      String(r.run).padEnd(3),
      r.end.padEnd(7),
      (r.candidates || '-').padEnd(15),
      fixed(r.pairRttMs).padStart(7),
      fixed(r.rtcpRttMs).padStart(7),
      fixed(r.audioJitterMs).padStart(7),
      fixed(r.videoJitterMs).padStart(7),
      fixed(r.audioLossPct, 2).padStart(6),
      fixed(r.videoLossPct, 2).padStart(6),
      fixed(r.firstAudioMs, 0).padStart(8),
    ].join(' ')
  )
);
const medians = Object.fromEntries(
  ['direct', 'relay'].map((mode) => {
    const of = (key) => median(results.filter((r) => r.mode === mode).map((r) => r[key]));
    return [
      mode,
      Object.fromEntries(
        [
          'pairRttMs',
          'rtcpRttMs',
          'audioJitterMs',
          'videoJitterMs',
          'audioLossPct',
          'videoLossPct',
          'firstAudioMs',
        ].map((key) => [key, of(key)])
      ),
    ];
  })
);
console.log(`medians: ${JSON.stringify(medians)}`);

// Over every sample of every run: the median and the 95th percentile of
// each mode, and what `relay` adds. A round trip crosses the relay twice,
// so the added one-way delay is half the added round-trip time; jitter is
// already one way.
const spread = Object.fromEntries(
  ['pairRttMs', 'audioRtcpRttMs', 'videoRtcpRttMs', 'audioJitterMs', 'videoJitterMs'].map((key) => {
    const of = (mode) => results.filter((r) => r.mode === mode).flatMap((r) => r.raw[key]);
    const direct = of('direct');
    const relay = of('relay');
    const half = key.includes('Rtt') ? 0.5 : 1;
    const added = (p) => {
      const [a, b] = [percentile(direct, p), percentile(relay, p)];
      return a === undefined || b === undefined ? undefined : (b - a) * half;
    };
    return [
      key,
      {
        samples: [direct.length, relay.length],
        direct: [percentile(direct, 50), percentile(direct, 95)],
        relay: [percentile(relay, 50), percentile(relay, 95)],
        addedOneWay: [added(50), added(95)],
      },
    ];
  })
);
console.log('over all samples (ms)   direct p50/p95   relay p50/p95   added one way p50/p95');
Object.entries(spread).forEach(([key, row]) =>
  console.log(
    [
      key.padEnd(22),
      `${fixed(row.direct[0])}/${fixed(row.direct[1])}`.padStart(16),
      `${fixed(row.relay[0])}/${fixed(row.relay[1])}`.padStart(15),
      `${fixed(row.addedOneWay[0], 2)}/${fixed(row.addedOneWay[1], 2)}`.padStart(22),
    ].join(' ')
  )
);
if (process.env.LATENCY_REPORT) {
  await writeFile(
    process.env.LATENCY_REPORT,
    JSON.stringify({ results, medians, spread }, null, 2)
  );
}
if (failures.length > 0) {
  console.log(`page errors:\n  ${[...new Set(pageErrors)].slice(0, 20).join('\n  ')}`);
}
assert.deepEqual(failures, [], 'calls that did not connect');
console.log('call-latency: all cases passed');
