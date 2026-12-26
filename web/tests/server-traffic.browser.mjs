// What a browser contacts while it uses a Dirac server (backend/host-server):
// never the homeserver, which only the server asks. The browser runs behind a
// recording proxy (loopback
// included) and every frame records its WebRTC, through a whole session:
// signing in to the server, adding an account by password and by single
// sign-on, rooms, pictures, avatars, uploads, a download, link previews, a
// location, the emoji board, search, every settings page, and a call (which
// a server whose calls are off refuses, and one whose calls go through it
// carries: then the call's media must flow through the server's TURN relay
// only). Every host other than the server's
// own address is listed, with what the page links to elsewhere; the suite
// fails on the homeserver (or the front before it), save the provider's page
// in the single sign-on step, which the page says leaves the server. What a
// link preview shows from elsewhere on the web (YouTube's player, a picture)
// loads as in the desktop app's window, and YouTube's player is asked for
// only once its play button is pressed. The server's Content Security
// Policy is checked too: the browser itself refuses what a page or a worker
// asks of the homeserver. Last, the account has a phone, and
// asking its other devices to verify wakes it through Dirac's push gateway:
// the Dirac server asks the gateway, through the proxy it is set to use (a
// second recorder), and the browser does not.
//
// It needs what the `server` suite needs, a third account (signed in by
// single sign-on through a stand-in provider), and DIRAC_TEST_RTC_FOCUS (a
// JWT service of a LiveKit SFU) for the call. TRAFFIC_REPORT names a file
// for the findings as JSON. The server takes its settings from the
// environment: run it as it comes (calls through its relay, which the suite
// puts on a free UDP port of 127.0.0.1 and lets reach the test's SFU on a
// private address), then with DIRAC_SERVER_CALLS=direct and with
// DIRAC_SERVER_CALLS=off. DIRAC_TEST_SFU_PATH is the path the media server is
// under (/livekit/sfu; empty: at its own address, as its JWT service names it).
// What the server asked the homeserver, by kind and by step, is counted and
// listed as well, so that two builds can be compared.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import {
  allowCalls,
  device,
  eventually,
  keepLinkPreviewsOff,
  png,
  say,
  signInPrompt,
} from './support/homeserver.mjs';
import { closeSettings, openPage, openSettings, settingRow } from './support/openSettings.mjs';
import { startRtcProxy } from './support/rtcProxy.mjs';
import { ssoGate } from './support/ssoGate.mjs';
import { trafficRecorder } from './support/trafficRecorder.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
const focus = process.env.DIRAC_TEST_RTC_FOCUS;
if (!homeserver || accounts.length < 3 || !binary || !focus) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER, DIRAC_TEST_RTC_FOCUS and three DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const port = Number(process.env.SERVER_TEST_PORT ?? 8097);
const PATIENCE = { timeout: 60_000 };

// The homeserver the app signs in to: a proxy that offers the test's JWT
// service for calls, behind a front that answers link previews as a
// homeserver does, with a picture elsewhere on the web.
// The call's media server is under a path of its address, as where it shares
// one with other services.
const sfuPath = process.env.DIRAC_TEST_SFU_PATH ?? '/livekit/sfu';
const rtc = await startRtcProxy({ homeserver, focus, port: 0, frontJwt: true, sfuPath });
const rtcUrl = `http://127.0.0.1:${rtc.port}`;
/** What the homeserver was asked: `kind` is the method and the path without its names. */
const asked = [];
const kindOf = (method, path) =>
  `${method} ${decodeURIComponent(path.split('?')[0])
    .replace(/\/(_matrix\/(?:client\/(?:v1\/)?)?media\/(?:v\d\/)?\w+)\/.*/, '/$1/…')
    .replace(/[!$@#][^/]+/g, (name) => `${name[0]}…`)
    .replace(/\/(keyBackup|devices|room_keys\/version|filter|state\/[^/]+)\/[^/]+$/, '/$1/…')
    .replace(/\/(send|sendToDevice|redact)\/([^/]+)\/.*/, '/$1/$2/…')}`;
/** What a sync brought, by the kinds of news in it: each answer asks for the next. */
const broughtBy = (answer) => {
  const { extensions = {}, rooms = {} } = answer;
  const { account_data: data, to_device: device, receipts, typing, e2ee } = extensions;
  const types = (events) => (events ?? []).map(({ type }) => type);
  return [
    ...types(data?.global).map((type) => `account data ${type}`),
    ...types(Object.values(data?.rooms ?? {}).flat()).map((type) => `room data ${type}`),
    ...Object.values(receipts?.rooms ?? {}).map(() => 'receipt'),
    ...Object.values(typing?.rooms ?? {}).map(() => 'typing'),
    ...types(device?.events).map((type) => `to device ${type}`),
    ...(e2ee?.device_lists?.changed ?? []).map(() => 'device list'),
    ...Object.values(rooms).map(({ timeline }) =>
      timeline?.length > 0 ? `timeline ${[...new Set(types(timeline))].sort().join('+')}` : 'room'
    ),
  ];
};
/** Keeps what the report says of a read marker or a sync beside its place in `asked`. */
const detail = (entry, path, sent, got) => {
  const body = JSON.parse(sent || '{}');
  if (path.includes('/read_markers')) {
    if (Object.keys(body).length === 0) return;
    const room = decodeURIComponent(path.split('/rooms/')[1].split('/')[0]);
    entry.marker = JSON.stringify([room, Object.entries(body).sort()]);
  } else entry.brought = [...new Set(got ? broughtBy(JSON.parse(got)) : ['left'])].sort();
};
const DETAILED = /\/read_markers$|\/org\.matrix\.simplified_msc3575\/sync(\?|$)/;
const front = await (async () => {
  const server = http.createServer(async (incoming, outgoing) => {
    const path = incoming.url ?? '/';
    const entry = { phase: recorder.phase, kind: kindOf(incoming.method, path), at: Date.now() };
    if (incoming.method !== 'OPTIONS') asked.push(entry);
    outgoing.on('close', () => {
      entry.took = Date.now() - entry.at;
    });
    const isDetailed = incoming.method === 'POST' && DETAILED.test(path);
    const [sent, got] = [[], []];
    const cors = { 'access-control-allow-origin': '*' };
    if (/\/preview_url(\?|$)/.test(path)) {
      outgoing.writeHead(200, { ...cors, 'content-type': 'application/json' });
      outgoing.end(
        JSON.stringify({
          'og:title': 'A page about boats',
          'og:description': 'Boats, mostly.',
          'og:image': 'https://images.example.net/boat.png',
          'og:image:width': 640,
          'og:image:height': 360,
        })
      );
      return;
    }
    if (path.startsWith('/.well-known/matrix/client')) {
      const found = await fetch(`${rtcUrl}${path}`).then((reply) => reply.json());
      found['m.homeserver'] = { base_url: frontUrl };
      outgoing.writeHead(200, { ...cors, 'content-type': 'application/json' });
      outgoing.end(JSON.stringify(found));
      return;
    }
    const target = new URL(path, rtcUrl);
    const headers = { ...incoming.headers, host: target.host };
    if (isDetailed) {
      delete headers['accept-encoding'];
      incoming.on('data', (chunk) => sent.push(chunk));
      outgoing.on('close', () => {
        const isWhole = outgoing.writableFinished && outgoing.statusCode === 200;
        const text = (chunks) => Buffer.concat(chunks).toString();
        detail(entry, path, text(sent), isWhole ? text(got) : '');
      });
    }
    const passed = http.request(target, { method: incoming.method, headers }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
      if (isDetailed) reply.on('data', (chunk) => got.push(chunk));
      reply.pipe(outgoing);
    });
    passed.on('error', () => outgoing.destroy());
    incoming.pipe(passed);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('no port for the front');
  return { server, url: `http://127.0.0.1:${address.port}` };
})();
const frontUrl = front.url;
const gate = await ssoGate(homeserver, accounts[2]);

const server = await diracServer({ binary, web, port });
const own = new URL(server.base);
const ownTarget = `${own.hostname}:${own.port}`;

const recorder = await trafficRecorder();
// What a server with a proxy of its own asks through it. Calls are off there:
// a proxy cannot carry them.
const GATEWAY = 'push.dirac.chat:443';
const serverRecorder = await trafficRecorder();
const proxied = await diracServer({
  binary,
  web,
  port: port + 1,
  env: { DIRAC_SERVER_PROXY: serverRecorder.proxy, DIRAC_SERVER_CALLS: 'off' },
});
const ownTargets = new Set([ownTarget, new URL(proxied.base).host]);
const browser = await chromium.launch({
  headless: true,
  args: [
    ...recorder.browserArgs,
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ],
});

const errors = [];
/** What the server says calls do: direct, relay or off. */
let callMode = 'relay';
/** Each step and whether it got through. */
const steps = [];
/** What a page of each step links to, shows or frames elsewhere. */
const elsewhere = [];

/** Every address in `page`'s frames that is not the server's own. */
const foreignReferences = async (page) => {
  const found = await Promise.all(
    page.frames().map((frame) =>
      frame
        .evaluate(() =>
          [...document.querySelectorAll('[href], [src], [action], [poster]')].flatMap((element) =>
            ['href', 'src', 'action', 'poster']
              .map((name) => element.getAttribute(name))
              .filter(Boolean)
              .map((value) => {
                try {
                  return {
                    tag: element.tagName.toLowerCase(),
                    url: new URL(value, document.baseURI).href,
                  };
                } catch {
                  return undefined;
                }
              })
              .filter(Boolean)
          )
        )
        .catch(() => [])
    )
  );
  return found
    .flat()
    .filter(({ url }) => /^(https?|wss?):/.test(url) && new URL(url).origin !== own.origin);
};

const step = async (page, name, run) => {
  recorder.phase = name;
  try {
    await run();
    steps.push({ name, done: true });
  } catch (error) {
    steps.push({ name, done: false, why: String(error?.message ?? error).split('\n')[0] });
  }
  // What a step started may still be on its way.
  await sleep(2500);
  if (page && !page.isClosed()) {
    (await foreignReferences(page)).forEach((reference) =>
      elsewhere.push({ phase: name, ...reference })
    );
  }
};

const run = async () => {
  await server.start();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['microphone', 'camera'],
  });
  await recorder.watchRtc(context);
  // The app's own config: the front and the single sign-on provider.
  await context.route(
    (url) => url.pathname === '/config.json',
    (route) =>
      route.fulfill({
        json: {
          defaultHomeserver: 0,
          homeserverList: [frontUrl, gate.url],
          allowCustomHomeservers: true,
          hashRouter: { enabled: true, basename: '/' },
        },
      })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page
    .addLocatorHandler(page.getByTestId('verify-later'), async () => {
      await page
        .getByTestId('verify-later')
        .click({ timeout: 10_000 })
        .catch(() => undefined);
    })
    .catch(() => undefined);

  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const meId = (await me.get('/account/whoami')).user_id;
  let plain;
  let sealed;

  await step(page, 'sign in to the server', () => signInToServer(page, server.base));

  await step(page, 'add an account by password', async () => {
    await page.goto(`${server.base}/#/login/${encodeURIComponent(frontUrl)}/`);
    await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
    await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
    await page.getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForURL(/#\/home\//, PATIENCE);
  });

  const openRoom = async (roomId, name) => {
    await page.goto(`${server.base}/#/home/`);
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await page.getByTestId('room-title').getByText(name).waitFor(PATIENCE);
  };
  const send = async (text) => {
    await say(page, text);
    await page.getByTestId('timeline').getByText(text).first().waitFor(PATIENCE);
  };

  await step(page, 'rooms and messages', async () => {
    plain = await me.createRoom({ name: 'Traffic plain', preset: 'public_chat' });
    sealed = await me.createRoom({
      name: 'Traffic sealed',
      preset: 'private_chat',
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
      ],
    });
    await friend.join(plain);
    await allowCalls(me, plain);
    await keepLinkPreviewsOff(page);
    await openRoom(plain, 'Traffic plain');
    await send('a plain hello');
    await friend.send(plain, 'and hello back');
    await page.getByTestId('timeline').getByText('and hello back').waitFor(PATIENCE);
  });

  await step(page, 'avatars', async () => {
    const mine = await me.upload(png(96, [40, 120, 200]));
    await me.put(`/profile/${encodeURIComponent(meId)}/avatar_url`, { avatar_url: mine });
    const room = await me.upload(png(96, [200, 120, 40]));
    await me.setState(plain, 'm.room.avatar', '', { url: room });
    const theirs = await friend.upload(png(96, [120, 200, 40]));
    const friendId = (await friend.get('/account/whoami')).user_id;
    await friend.put(`/profile/${encodeURIComponent(friendId)}/avatar_url`, { avatar_url: theirs });
    await friend.send(plain, 'with a face now');
    await page.getByTestId('timeline').getByText('with a face now').waitFor(PATIENCE);
  });

  await step(page, 'pictures and files from others', async () => {
    const picture = await friend.upload(png(320, [90, 30, 160]));
    await friend.sendEvent(plain, 'm.room.message', {
      msgtype: 'm.image',
      body: 'harbor.png',
      url: picture,
      info: { mimetype: 'image/png', w: 320, h: 320, size: 1000 },
    });
    const text = await friend.upload(Buffer.from('a few words in a file\n'), 'text/plain');
    await friend.sendEvent(plain, 'm.room.message', {
      msgtype: 'm.file',
      body: 'notes.txt',
      url: text,
      info: { mimetype: 'text/plain', size: 22 },
    });
    await page.getByTestId('timeline').getByText('notes.txt').first().waitFor(PATIENCE);
    await page
      .getByTestId('timeline')
      .locator('img[data-image-loaded="true"]')
      .first()
      .waitFor(PATIENCE)
      .catch(() => undefined);
  });

  await step(page, 'download a file', async () => {
    const downloaded = page.waitForEvent('download', PATIENCE);
    await page
      .getByTestId('timeline')
      .getByRole('button', { name: /^Download/ })
      .last()
      .click(PATIENCE);
    await (await downloaded).path();
  });

  await step(page, 'upload a picture to an encrypted room and view it', async () => {
    await openRoom(sealed, 'Traffic sealed');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles({
      name: 'sealed.png',
      mimeType: 'image/png',
      buffer: png(320, [30, 90, 160]),
    });
    await page.getByText('sealed.png').first().waitFor(PATIENCE);
    const composer = page.locator('[data-editable-name="RoomInput"]').first();
    await composer.click();
    await page.keyboard.press('Enter');
    await page
      .getByTestId('timeline')
      .locator('img[data-image-loaded="true"]')
      .first()
      .waitFor(PATIENCE);
  });

  await step(page, 'link previews', async () => {
    await openRoom(plain, 'Traffic plain');
    await send('https://example.org/boats');
    await send('https://www.youtube.com/watch?v=aBcDeFgHiJk');
    await send('https://x.com/someone/status/1234567890123456789');
    await sleep(3000);
    // YouTube's player: not asked for before its play button, then framed
    // from www.youtube-nocookie.com, which the page's policy allows.
    const player = () =>
      recorder.seen.some((entry) => entry.target === 'www.youtube-nocookie.com:443');
    assert.ok(!player(), "YouTube's player was asked for before the click");
    const refused = [];
    const hear = (message) => {
      if (/Content Security Policy/i.test(message.text())) refused.push(message.text());
    };
    page.on('console', hear);
    await page
      .getByTestId('timeline')
      .getByRole('button', { name: /^Play / })
      .first()
      .click(PATIENCE);
    const src = await page
      .getByTestId('timeline')
      .locator('iframe[src^="https://www.youtube-nocookie.com/embed/aBcDeFgHiJk?"]')
      .first()
      .getAttribute('src', PATIENCE);
    assert.ok(src?.includes('autoplay=1'), String(src));
    await eventually(async () => player(), PATIENCE);
    await sleep(1000);
    page.off('console', hear);
    assert.deepEqual(refused, [], "the page's policy refused YouTube's player");
  });

  await step(page, 'a location', async () => {
    await friend.sendEvent(plain, 'm.room.message', {
      msgtype: 'm.location',
      body: 'Here',
      geo_uri: 'geo:40.7,-74.0',
    });
    await page
      .getByTestId('timeline')
      .getByRole('link', { name: 'Open in OpenStreetMap' })
      .first()
      .waitFor(PATIENCE);
  });

  await step(page, 'emoji and stickers', async () => {
    await page.getByRole('button', { name: 'Emoji', exact: true }).first().click(PATIENCE);
    await sleep(2000);
    await page.keyboard.press('Escape');
  });

  await step(page, 'search', async () => {
    const bar = page.getByRole('textbox', { name: 'Search messages' }).first();
    await bar.click(PATIENCE);
    await bar.fill('hello');
    await bar.press('Enter');
    await page.getByTestId('search-column').waitFor(PATIENCE);
    await sleep(2000);
  });

  await step(page, 'every settings page', async () => {
    await page.goto(`${server.base}/#/home/`);
    await openSettings(page, undefined, PATIENCE);
    for (const name of [
      'Account',
      'Notifications',
      'Privacy',
      'Devices & Encryption',
      'Emojis & Stickers',
      'Appearance',
      'Messages',
      'Media',
      'This Browser',
      'Storage',
      'About',
      'Developer Tools',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await openPage(page, name, { timeout: 10_000 });
      // The menu has the developer tools once their switch is on.
      // eslint-disable-next-line no-await-in-loop
      if (name === 'About') await settingRow(page, 'developer').getByRole('switch').click(PATIENCE);
      // eslint-disable-next-line no-await-in-loop
      await sleep(1500);
    }
    await closeSettings(page, PATIENCE);
  });

  await step(page, 'the browser itself refuses the homeserver', async () => {
    // The server's Content Security Policy: what the page, or a worker it
    // starts, asks of the homeserver never leaves the browser.
    // (Pictures and videos may load from anywhere, as in the desktop app's
    // window, for what link previews show; the app loads the homeserver's
    // media through the server, which every other step checks.)
    const refused = await page.evaluate(async (elsewhere) => {
      const outcome = (promise) =>
        promise.then(
          () => 'reached',
          () => 'refused'
        );
      const fetched = await outcome(fetch(elsewhere));
      const worker = await new Promise((done) => {
        const source = `fetch(${JSON.stringify(
          elsewhere
        )}).then(() => postMessage('reached'), () => postMessage('refused'))`;
        const started = new Worker(
          URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
        );
        started.onmessage = (event) => done(event.data);
        started.onerror = () => done('refused');
      });
      const socket = await new Promise((done) => {
        try {
          const opened = new WebSocket(elsewhere.replace(/^http/, 'ws'));
          opened.onopen = () => done('reached');
          opened.onerror = () => done('refused');
        } catch {
          done('refused');
        }
      });
      return { fetched, worker, socket };
    }, `${frontUrl}/_matrix/client/versions`);
    assert.deepEqual(refused, { fetched: 'refused', worker: 'refused', socket: 'refused' });
  });

  await step(page, 'a call', async () => {
    await openRoom(plain, 'Traffic plain');
    const calls = await page.evaluate(
      () => document.querySelector('meta[name="dirac-calls"]')?.getAttribute('content') ?? 'relay'
    );
    callMode = calls;
    const button = page.getByTestId('room-call');
    if (calls === 'off') {
      // A call would connect this device to the call service itself: the
      // server refuses calls, and the page says so.
      await button.waitFor(PATIENCE);
      assert.ok(await button.isDisabled(), 'a call could start');
      await button.hover({ force: true });
      await page.getByText('Calls are off on this Dirac server').waitFor(PATIENCE);
      return;
    }
    await button.click(PATIENCE);
    await page.locator('iframe[title="Call Embed"]').waitFor({ state: 'attached', ...PATIENCE });
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !recorder.rtc.some((entry) => entry.kind === 'pair')) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(500);
    }
    assert.ok(
      recorder.rtc.some((entry) => entry.kind === 'pair'),
      'the call never connected'
    );
    if (sfuPath) {
      const signaling = `${sfuPath}/rtc`;
      assert.ok(
        rtc.sfuRequests.some((path) => path === signaling || path.startsWith(`${signaling}/`)),
        'the call was not made at the media server under its path'
      );
    }
    await sleep(4000);
    await page.goto(`${server.base}/#/home/`);
  });

  await step(page, 'add an account by single sign-on', async () => {
    await page.evaluate((server) => {
      window.location.hash = `/home/?addAccount=1&addAccountServer=${encodeURIComponent(server)}`;
    }, gate.url);
    const dialog = page.getByTestId('add-account');
    // The one step that leaves the server, and the page says so first.
    await dialog.getByTestId('sso-from-this-device').waitFor(PATIENCE);
    const opened = context.waitForEvent('page', { timeout: 20_000 }).catch(() => undefined);
    await dialog.getByRole('button', { name: 'Continue with SSO' }).click(PATIENCE);
    const approve = (where) => where.getByRole('link', { name: 'Approve' });
    const provider =
      (await Promise.race([
        opened,
        approve(page)
          .waitFor(PATIENCE)
          .then(() => page),
      ])) ?? page;
    await approve(provider).click(PATIENCE);
    await page.getByTestId('add-account').waitFor({ state: 'detached', ...PATIENCE });
  });

  await context.close();

  await step(undefined, 'waking a phone to verify this device', async () => {
    const phone = { app_id: 'chat.dirac', pushkey: 'a-phone-of-the-traffic-suite' };
    await me.post('/pushers/set', {
      ...phone,
      kind: 'http',
      app_display_name: 'Dirac',
      device_display_name: 'PHONE',
      lang: 'en',
      append: true,
      data: {
        url: 'https://push.dirac.chat/_matrix/push/v1/notify',
        format: 'event_id_only',
        tag: 'a-tag-of-the-traffic-suite',
      },
    });
    try {
      await proxied.start();
      const asking = await (await browser.newContext()).newPage();
      await signInToServer(asking, proxied.base);
      await asking.goto(`${proxied.base}/#/login/${encodeURIComponent(homeserver)}/`);
      await asking.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
      await asking.locator('input[name="passwordInput"]').fill(accounts[0].password);
      await asking.getByRole('button', { name: 'Sign In', exact: true }).click();
      const toGateway = () => serverRecorder.seen.filter(({ target }) => target === GATEWAY);
      assert.equal(toGateway().length, 0, 'the gateway was asked before anything was');
      await signInPrompt(asking)
        .getByRole('button', { name: 'Use Another Device' })
        .click(PATIENCE);
      await eventually(async () => toGateway().length > 0, PATIENCE);
      // Long enough for the browser to have asked as well, if it did.
      await sleep(5000);
      await asking.context().close();
    } finally {
      await me.post('/pushers/set', { ...phone, kind: null });
    }
  });
};

const report = () => {
  const foreign = recorder.seen.filter((entry) => !ownTargets.has(entry.target));
  const byTarget = new Map();
  foreign.forEach((entry) => {
    const kept = byTarget.get(entry.target) ?? {
      target: entry.target,
      phases: new Set(),
      paths: new Set(),
      kinds: new Set(),
    };
    kept.phases.add(entry.phase);
    kept.kinds.add(entry.kind);
    if (entry.path && kept.paths.size < 6) kept.paths.add(`${entry.method} ${entry.path}`);
    byTarget.set(entry.target, kept);
  });
  const hosts = [...byTarget.values()].map((kept) => ({
    target: kept.target,
    phases: [...kept.phases],
    kinds: [...kept.kinds],
    paths: [...kept.paths],
  }));
  const webrtc = recorder.rtc.map(
    ({ frame, ...entry }) =>
      /** @type {{ phase: string, kind: string, frame?: string, [key: string]: any }} */ ({
        frame: frame && new URL(frame).pathname,
        ...entry,
      })
  );
  const links = [
    ...new Map(elsewhere.map((entry) => [`${entry.tag} ${entry.url}`, entry])).values(),
  ];
  /** @type {Record<string, Record<string, number>>} */
  const requests = {};
  asked.forEach(({ phase, kind }) => {
    requests[kind] ??= {};
    requests[kind][phase] = (requests[kind][phase] ?? 0) + 1;
  });
  // One without a body says that the account is online (`send_marker` in `presence.rs`).
  const markers = asked.flatMap(({ marker }) => marker ?? []);
  const repeated = markers.filter((marker, index) => markers.indexOf(marker) !== index);
  /** @type {Record<string, number>} */
  const syncs = {};
  asked.forEach(({ brought }) => {
    if (!brought) return;
    const what = brought.join(', ') || 'nothing';
    syncs[what] = (syncs[what] ?? 0) + 1;
  });
  return {
    server: ownTarget,
    steps,
    hosts,
    webrtc,
    links,
    requests,
    markers,
    repeated,
    syncs,
    asked,
  };
};

let findings;
try {
  await run();
} catch (error) {
  errors.push(String(error?.stack ?? error));
} finally {
  findings = report();
  await browser.close();
  await server.remove();
  await proxied.remove();
  await recorder.close();
  serverRecorder.close();
  await gate.close?.();
  rtc.close();
  front.server.close();
}

const tag = (labels) => labels.join(', ');
console.log(
  `steps:\n${findings.steps
    .map((s) => `  ${s.done ? 'ok  ' : 'FAIL'} ${s.name}${s.why ? ` (${s.why})` : ''}`)
    .join('\n')}`
);
console.log(`hosts other than the server (${findings.server}):`);
findings.hosts.forEach((host) =>
  console.log(
    `  ${host.target} [${tag(host.kinds)}] in: ${tag(host.phases)}\n      ${host.paths.join(
      '\n      '
    )}`
  )
);
console.log(`the homeserver was asked ${asked.length} times:`);
Object.entries(findings.requests)
  .sort(([a], [b]) => a.localeCompare(b))
  .forEach(([kind, phases]) => {
    const count = Object.values(phases).reduce((sum, one) => sum + one, 0);
    console.log(`  ${String(count).padStart(4)}  ${kind}`);
  });
console.log(
  `read markers: ${findings.markers.length}, sent again unchanged: ${findings.repeated.length}`
);
console.log('syncs, by what they brought:');
Object.entries(findings.syncs)
  .sort(([, a], [, b]) => b - a)
  .forEach(([what, count]) => console.log(`  ${String(count).padStart(4)}  ${what}`));
console.log('webrtc:');
findings.webrtc.forEach((entry) => console.log(`  ${JSON.stringify(entry)}`));
console.log('referenced elsewhere (links, pictures, frames):');
findings.links.forEach((entry) => console.log(`  ${entry.phase}: <${entry.tag}> ${entry.url}`));
if (errors.length > 0) console.log(`page errors:\n  ${errors.join('\n  ')}`);
if (process.env.TRAFFIC_REPORT) {
  await writeFile(process.env.TRAFFIC_REPORT, JSON.stringify(findings, null, 2));
}

// Single sign-on loads the provider's page in this browser: the one
// contact allowed, with the provider, in that step only.
const SSO = 'add an account by single sign-on';
const gateTarget = new URL(gate.url).host;
const connected = findings.webrtc.filter((entry) => entry.kind === 'pair');
const configs = findings.webrtc.filter((entry) => entry.kind === 'config');
const ownRelay = (url) =>
  typeof url === 'string' && new RegExp(`^turns?:${own.hostname.replace(/\./g, '\\.')}:`).test(url);
const relayed = (local) =>
  local?.type === 'relay' || (Boolean(local?.relayProtocol) && ownRelay(local?.url));
// The homeserver, as the app knows it (the front) and behind it.
const homeserverTargets = new Set(
  [homeserver, frontUrl, rtcUrl].map((url) => {
    const u = new URL(url);
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  })
);
const leaks = [
  ...new Set(
    recorder.seen
      .filter((entry) => homeserverTargets.has(entry.target))
      .filter((entry) => !(entry.phase === SSO && entry.target === gateTarget))
      .map((entry) => `${entry.target} in ${entry.phase}`)
  ),
];
/** What leaves the device by the owner's choice, listed but not failed. */
const known = [];
if (callMode === 'relay') {
  // A call's media goes through the server's own TURN relay, every time:
  // each connected pair's local candidate came from it (a relay candidate,
  // or one the SFU's answers revealed behind it, which Chrome calls
  // peer-reflexive and still marks as relayed), every peer connection
  // allowed relay candidates only, with the server's relay as its only ICE
  // server, and gathered no other.
  leaks.push(
    ...connected
      .filter((entry) => !relayed(entry.local))
      .map((entry) => `WebRTC over a ${entry.local?.type} candidate to ${entry.remote?.address}`),
    ...connected
      .filter((entry) => entry.local?.url !== undefined && !ownRelay(entry.local.url))
      .map((entry) => `WebRTC through ${entry.local.url}`),
    ...new Set(
      configs.flatMap((entry) => [
        ...(entry.policy === 'relay'
          ? []
          : [`a peer connection allowed ${entry.policy} candidates`]),
        ...entry.servers.filter((url) => !ownRelay(url)).map((url) => `ICE server ${url}`),
      ])
    ),
    ...new Set(
      findings.webrtc
        .filter((entry) => entry.kind === 'local' && !/ typ relay( |$)/.test(entry.candidate))
        .map((entry) => `a local candidate other than the relay: ${entry.candidate.split(' ')[7]}`)
    )
  );
} else {
  // Direct calls: the media goes to the call's server from this device, as
  // the call view says; no STUN server elsewhere is asked for its address.
  known.push(
    ...new Set(
      connected.map(
        (entry) => `call media directly to ${entry.remote?.address}:${entry.remote?.port}`
      )
    )
  );
  leaks.push(
    ...new Set(
      configs.flatMap((entry) =>
        entry.servers.filter((url) => /^stuns?:/i.test(url)).map((url) => `STUN server ${url}`)
      )
    )
  );
}
console.log(`calls: ${callMode}; known, by the owner's choice:`);
known.forEach((entry) => console.log(`  ${entry}`));
const unfinished = findings.steps.filter((s) => !s.done).map((s) => s.name);
assert.deepEqual(leaks, [], 'the browser contacted the homeserver');
assert.deepEqual(unfinished, [], 'steps that did not finish');
console.log('server-traffic: all cases passed');
