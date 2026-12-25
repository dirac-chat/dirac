// Pictures never end as broken images, whatever the homeserver does while a
// room full of them is open. One account, signed in through a proxy that
// misbehaves on demand (`support/faultProxy.mjs`); a friend posts rooms of
// plain and encrypted pictures (encrypted attachments, decrypted in the
// page). Every 100 ms, and at every `error` event, the page counts images
// that ended broken (loaded, with no picture: `naturalWidth` 0) and image
// errors on `blob:` addresses. Each step opens a room nobody has loaded yet:
//
// - outage: the homeserver cannot be reached for 15 seconds (connections
//   cut, then answered 503 as by a proxy whose homeserver is down): once it
//   answers again, every picture shows, without a press of Retry;
// - long: the homeserver cannot be reached for 40 seconds, longer than a
//   picture is tried again by itself: its place says that there is no
//   connection, with no Retry to press, and once the homeserver answers
//   again, every picture shows by itself;
// - refused: media answered 429 "Server is unavailable" and 503 for 6
//   seconds: every picture shows after;
// - truncated: every media answer cut short (a clean end after 40 bytes, as a
//   proxy that passes an upstream cut on as the end of the file does) until
//   each picture was answered so once: every picture shows after, without a
//   press of Retry, and none is left broken meanwhile;
// - renewal: every access token stops working as the room opens (on a
//   homeserver that renews sessions): every picture shows;
// - worker: the service worker that fetches media is stopped, and the
//   browser told its memory is short, while the pictures load: every
//   picture shows;
// - newer: on a build (`BUILT=1`), its worker's file is replaced, as a
//   deployment does, a second tab finds the new worker, and it takes this
//   tab over: every picture of the next room shows;
// - idle: the tab is frozen for 20 seconds, as a browser freezes a tab left
//   in the background, and its workers stopped: every picture shows after;
// - revisit: every room seen again after the object URLs of the rows that
//   went had time to go: every picture shows at once.
//
// Nothing broken is allowed at any sample, in any step. It needs what the
// `app` suite needs, and two accounts. `MEDIA_OUTAGE_KEEP_GOING` runs every
// step after one failed, to count them all. `MEDIA_OUTAGE_ONLY` names the steps
// to run.

import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';
import { faultProxy } from './support/faultProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const only = process.env.MEDIA_OUTAGE_ONLY?.split(',');
const runs = (step) => !only || only.includes(step);

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);
const PATIENCE = { timeout: 60_000 };
/** How long every picture of a room has to show once the fault is gone. */
const SHOW_WITHIN_MS = 45_000;
/** The worker of a build (`BUILT=1`), which the `newer` step replaces. */
const BUILT_WORKER = 'dist/sw.js';
const MEDIA = '/_matrix/client/v1/media/(download|thumbnail)/';

// Sessions that renew, as MAS's do: the renewal step needs a refresh token.
const proxy = await faultProxy(homeserver, { askRefresh: true });
const errors = [];
// Every step runs and is counted even after one failed (for a comparison).
const keepGoing = !!process.env.MEDIA_OUTAGE_KEEP_GOING;
const failures = [];

const b64 = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const b64url = (bytes) => b64(bytes).replace(/\+/g, '-').replace(/\//g, '_');

/** An encrypted attachment of `bytes`, as a client that encrypts files sends it. */
const encrypt = (bytes) => {
  const key = randomBytes(32);
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const data = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return {
    data,
    file: (url) => ({
      url,
      key: {
        kty: 'oct',
        key_ops: ['encrypt', 'decrypt'],
        alg: 'A256CTR',
        k: b64url(key),
        ext: true,
      },
      iv: b64(iv),
      hashes: { sha256: b64(createHash('sha256').update(data).digest()) },
      v: 'v2',
    }),
  };
};

/** A room of two plain and two encrypted pictures, each its own color. */
const gallery = async (me, friend, name, seed) => {
  const room = await friend.createRoom({ name, preset: 'private_chat', invite: [me.userId] });
  await me.join(room);
  for (let i = 0; i < 4; i += 1) {
    /** @type {[number, number, number]} */
    const color = [(seed * 53 + i * 71) % 256, (seed * 97 + i * 31) % 256, (i * 113) % 256];
    const picture = png(96, color);
    const body = `tile-${name}-${i}.png`;
    const info = { mimetype: 'image/png', w: 96, h: 96, size: picture.length };
    if (i % 2 === 0) {
      const url = await friend.upload(picture);
      await friend.sendEvent(room, 'm.room.message', { msgtype: 'm.image', body, url, info });
    } else {
      const sealed = encrypt(picture);
      const url = await friend.upload(sealed.data, 'application/octet-stream');
      await friend.sendEvent(room, 'm.room.message', {
        msgtype: 'm.image',
        body,
        file: sealed.file(url),
        info,
      });
    }
  }
  await friend.send(room, `${name} is ready`);
  return { room, name };
};

/** Watches every picture of the page for a broken state, until `report`. */
const watchPictures = (page) =>
  page.evaluate(() => {
    const state = { samples: 0, broken: [], blobErrors: 0, errors: 0 };
    Reflect.set(window, 'pictureWatch', state);
    const look = (why) => {
      state.samples += 1;
      document.querySelectorAll('img[alt^="tile-"]').forEach((img) => {
        const element = /** @type {HTMLImageElement} */ (img);
        if (element.complete && element.naturalWidth === 0 && element.getAttribute('src')) {
          const entry = `${why}: ${element.alt}`;
          if (!state.broken.includes(entry)) state.broken.push(entry);
        }
      });
    };
    document.addEventListener(
      'error',
      (event) => {
        const target = event.target;
        if (!(target instanceof HTMLImageElement)) return;
        state.errors += 1;
        if (target.src.startsWith('blob:')) state.blobErrors += 1;
        look('error');
      },
      true
    );
    setInterval(() => look('sample'), 100);
  });

const pictures = (page) =>
  page.evaluate(() => {
    const state = Reflect.get(window, 'pictureWatch');
    return { ...state, broken: [...state.broken] };
  });

/** Every picture of `room` shows (a picture, not a broken image) within the time given. */
const allShown = async (page, name, timeout = SHOW_WITHIN_MS) =>
  eventually(
    () =>
      page.evaluate((prefix) => {
        const images = [...document.querySelectorAll(`img[alt^="${prefix}"]`)].map(
          (img) => /** @type {HTMLImageElement} */ (img)
        );
        const shown = images.filter((img) => img.complete && img.naturalWidth > 0);
        return new Set(shown.map((img) => img.alt)).size === 4;
      }, `tile-${name}-`),
    { timeout, every: 250 }
  );

const open = async (page, { name }) => {
  await page.getByText(name, { exact: true }).first().click(PATIENCE);
  await page.getByText(`${name} is ready`).waitFor(PATIENCE);
};

// Accounts can be reused (the MAS fixture's): this run's rooms by name.
const RUN = Math.random().toString(36).slice(2, 7);
const LOBBY = `Lobby ${RUN}`;

const pressedRetry = (page) => page.getByRole('button', { name: 'Retry' }).count();

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const rooms = {};
  for (const [index, step] of [
    'outage',
    'long',
    'refused',
    'truncated',
    'renewal',
    'worker',
    'newer',
    'idle',
  ].entries()) {
    if (runs(step)) rooms[step] = await gallery(me, friend, `Gallery ${step} ${RUN}`, index + 1);
  }
  const lobby = await friend.createRoom({
    name: LOBBY,
    preset: 'private_chat',
    invite: [me.userId],
  });
  await me.join(lobby);
  await friend.send(lobby, 'welcome to the lobby');

  const context = page.context();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  await goOnUnverified(page);
  await page.goto(`${base}/`);
  await page.waitForURL(/#\/login\//, PATIENCE);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);
  await page.getByText(LOBBY, { exact: true }).first().click(PATIENCE);
  await page.getByText('welcome to the lobby').waitFor(PATIENCE);
  await watchPictures(page);

  /** Checks the step: everything shows, nothing broke, no Retry needed. */
  const settle = async (step) => {
    const room = rooms[step];
    const shown = await allShown(page, room.name).then(
      () => true,
      () => false
    );
    const seen = await pictures(page);
    const retry = await pressedRetry(page);
    console.log(
      `${step}: ${shown ? 'all shown' : 'NOT all shown'}; samples ${seen.samples}, broken ${
        seen.broken.length
      }, image errors ${seen.errors} (blob ${seen.blobErrors}), Retry buttons ${retry}`
    );
    const check = () => {
      assert.ok(shown, `${step}: not every picture showed within ${SHOW_WITHIN_MS} ms`);
      assert.deepEqual(seen.broken, [], `${step}: a picture ended broken`);
      assert.equal(retry, 0, `${step}: a picture waits for Retry`);
    };
    if (!keepGoing) {
      check();
      return;
    }
    try {
      check();
    } catch (error) {
      failures.push(String(error.message ?? error));
    }
    // The next step counts its own.
    await page.evaluate(() => {
      const state = Reflect.get(window, 'pictureWatch');
      state.broken.length = 0;
      state.errors = 0;
      state.blobErrors = 0;
    });
  };

  if (runs('outage')) {
    proxy.faults = { resetShare: 1 };
    proxy.drop();
    const opened = open(page, rooms.outage).catch((error) => error);
    await sleep(5_000);
    proxy.faults = { unavailableShare: 1 };
    await sleep(10_000);
    proxy.faults = {};
    const failed = await opened;
    if (failed instanceof Error) await open(page, rooms.outage);
    await settle('outage');
  }

  if (runs('long')) {
    // Opened before, so that the room's messages are there without a
    // connection; its pictures are not.
    proxy.faults = { resetShare: 1, paths: MEDIA };
    await open(page, rooms.long);
    proxy.faults = { resetShare: 1 };
    proxy.drop();
    await page
      .getByText('Offline. The image will load when you reconnect.')
      .first()
      .waitFor(PATIENCE);
    await sleep(20_000);
    assert.equal(await pressedRetry(page), 0, 'long: a picture asks for a Retry');
    proxy.faults = {};
    await settle('long');
  }

  if (runs('refused')) {
    proxy.faults = { overloadShare: 0.5, unavailableShare: 1, paths: MEDIA };
    await open(page, rooms.refused);
    await sleep(6_000);
    proxy.faults = {};
    await settle('refused');
  }

  if (runs('truncated')) {
    const from = proxy.log.length;
    proxy.faults = { truncateShare: 1, paths: MEDIA };
    await open(page, rooms.truncated);
    // Until every picture was answered cut short once (four originals; their
    // thumbnails too, where asked).
    await eventually(
      () =>
        proxy.log
          .slice(from)
          .filter((entry) => entry.fault === 'truncated' && entry.path.includes('/download/'))
          .length >= 4,
      PATIENCE
    ).catch(() => undefined);
    await sleep(500);
    proxy.faults = {};
    const cut = proxy.log.slice(from).filter((entry) => entry.fault === 'truncated').length;
    console.log(`truncated: ${cut} media answers cut short`);
    assert.ok(cut > 0, 'truncated: no media answer was cut short');
    await settle('truncated');
  }

  if (runs('renewal')) {
    if (!proxy.renewable()) {
      console.log('renewal: skipped, the homeserver handed out no refresh token');
    } else {
      proxy.revoke();
      await open(page, rooms.renewal);
      await settle('renewal');
    }
  }

  if (runs('worker')) {
    const cdp = await context.newCDPSession(page);
    const stopWorkers = () => cdp.send('ServiceWorker.stopAllWorkers').catch(() => undefined);
    await cdp.send('ServiceWorker.enable').catch(() => undefined);
    const opened = open(page, rooms.worker);
    await stopWorkers();
    await cdp
      .send('Memory.simulatePressureNotification', { level: 'critical' })
      .catch(() => undefined);
    await sleep(300);
    await stopWorkers();
    await opened;
    await settle('worker');
  }

  if (runs('newer')) {
    const script = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '');
    const built = script && new URL(script).pathname === '/sw.js' && existsSync(BUILT_WORKER);
    if (!built) {
      // The dev server makes its worker from the source on every request.
      console.log('newer: skipped, it needs a build (BUILT=1) whose worker a deployment replaces');
    } else {
      await page.evaluate(() => {
        Reflect.set(window, 'controllerChanges', 0);
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          Reflect.set(window, 'controllerChanges', Reflect.get(window, 'controllerChanges') + 1);
        });
      });
      // A deployment: the worker's file is replaced. A second tab finds the
      // new worker, and it takes every tab over at once.
      const deployed = readFileSync(BUILT_WORKER);
      writeFileSync(BUILT_WORKER, `${deployed}\n// a newer build\n`);
      try {
        const second = await context.newPage();
        await second.goto(`${base}/config.json`);
        await second.evaluate(async () => {
          await (await navigator.serviceWorker.getRegistration('/'))?.update();
        });
        await page.waitForFunction(
          () =>
            Reflect.get(window, 'controllerChanges') > 0 && !!navigator.serviceWorker.controller,
          null,
          PATIENCE
        );
        console.log('newer: a new worker took the tab over');
        await second.close();
      } finally {
        writeFileSync(BUILT_WORKER, deployed);
      }
      await open(page, rooms.newer);
      await settle('newer');
    }
  }

  if (runs('idle')) {
    const cdp = await context.newCDPSession(page);
    await page.getByText(LOBBY, { exact: true }).first().click(PATIENCE);
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    await cdp.send('ServiceWorker.enable').catch(() => undefined);
    await cdp.send('ServiceWorker.stopAllWorkers').catch(() => undefined);
    await sleep(20_000);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await open(page, rooms.idle);
    await settle('idle');
  }

  // Every room again, after the rows that went had their URLs go.
  if (runs('revisit')) {
    await page.getByText(LOBBY, { exact: true }).first().click(PATIENCE);
    await page.getByText('welcome to the lobby').waitFor(PATIENCE);
    await sleep(7_000);
    for (const room of Object.values(rooms)) {
      await open(page, room);
      await allShown(page, room.name, 20_000);
    }
    const seen = await pictures(page);
    console.log(
      `revisit: shown; samples ${seen.samples}, broken ${seen.broken.length}, image errors ${seen.errors} (blob ${seen.blobErrors})`
    );
    assert.deepEqual(seen.broken, [], 'revisit: a picture ended broken');
  }
  assert.deepEqual(failures, [], 'steps failed');
};

let failed = false;
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
try {
  await run(page);
  assert.deepEqual(errors, [], 'page errors');
  console.log('media-outage: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await page
    .screenshot({ path: 'tmp/media-outage-failure.png', fullPage: false })
    .catch(() => undefined);
} finally {
  await browser.close();
  proxy.close();
}
process.exit(failed ? 1 : 0);
