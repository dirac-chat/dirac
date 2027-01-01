// Drives what a new device shows of its message keys after its verification,
// over time, in the real app against a real homeserver whose key backup is
// large. Two new devices, one verified with the Recovery Key and one by emoji,
// each reach the homeserver through a gate of their own, which adds 6,000 keys
// to the backup and for 40 seconds cuts every download of it off half way.
// - The keys never show as complete before the whole backup was received, and
//   once they do, every room written in before is readable.
// - From the verification on, the rail shows no shield, and Devices never goes
//   from complete back to loading, for `DIRAC_STEADY_MINUTES` (3) minutes
//   with a reload in between.
// - Meanwhile a key that the first device uploads only then (its uploads for
//   one room are held back) turns that room's message readable where it stands.
// With DIRAC_STEADY_ANDROID, the serial of a device or emulator with the test
// app just started on cleared data and `adb reverse tcp:18555 tcp:18555`, that
// app takes the place of the device verified with the Recovery Key, or by
// emoji with DIRAC_STEADY_ANDROID_METHOD=Emoji.
// It needs what the `app` suite needs, and an account that has never used
// encryption; see the README.

import assert from 'node:assert/strict';
import http from 'node:http';
import { _android as android } from 'playwright-core';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { extraKeys } from './support/backupKeys.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  say,
  signInPrompt,
} from './support/homeserver.mjs';
import { closeDevices, keysState, openDevices, watchShield } from './support/messageKeys.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const PATIENCE = { timeout: 120_000 };
const WATCH_MS = Number(process.env.DIRAC_STEADY_MINUTES ?? 3) * 60_000;
const androidSerial = process.env.DIRAC_STEADY_ANDROID;
const androidMethod = process.env.DIRAC_STEADY_ANDROID_METHOD ?? 'Recovery Key';
assert.ok(['Recovery Key', 'Emoji'].includes(androidMethod), androidMethod);
/** How long the homeserver's connection cuts every download of the backup. */
const CUT_FOR_MS = 40_000;
const ANDROID_GATE_PORT = 18555;
const ADDED_KEYS = 6_000;
const OTHER_ROOMS = 30;
const ROOMS = ['Harbor Log 1', 'Harbor Log 2', 'Harbor Log 3'];
const LATE = 'Late Log';

const errors = [];
const consoleLines = [];
const pages = [];
const gates = [];

let added = {};
/** The room whose keys the first device may not upload yet. */
let heldRoom;

/**
 * A gate in front of the homeserver, for one device. `state.cutSoFar` counts
 * the downloads of the whole backup cut half way, `state.whole` those sent
 * whole.
 */
const gateFor = async (port = 0) => {
  const state = { first: undefined, cutSoFar: 0, whole: 0, url: '' };
  const agent = new http.Agent();
  const upstream = new URL(homeserver);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://gate');
    const answer = (status, body) => {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      response.end(JSON.stringify(body));
    };
    if (url.pathname.startsWith('/.well-known/')) {
      answer(404, { errcode: 'M_NOT_FOUND' });
      return;
    }
    const whole = request.method === 'GET' && /\/room_keys\/keys$/.test(url.pathname);
    const upload = request.method === 'PUT' && /\/room_keys\/keys/.test(url.pathname);
    const forwarded = http.request(
      {
        agent,
        host: upstream.hostname,
        port: upstream.port,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, host: upstream.host },
      },
      (reply) => {
        if (!whole || reply.statusCode !== 200) {
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(response);
          return;
        }
        const chunks = [];
        reply.on('data', (chunk) => chunks.push(chunk));
        reply.on('end', () => {
          const rooms = {};
          const add = (from) =>
            Object.entries(from).forEach(([room, { sessions }]) => {
              rooms[room] ??= { sessions: {} };
              Object.assign(rooms[room].sessions, sessions);
            });
          add(added);
          add(JSON.parse(Buffer.concat(chunks).toString()).rooms);
          const body = Buffer.from(JSON.stringify({ rooms }));
          state.first ??= Date.now();
          if (Date.now() - state.first < CUT_FOR_MS) {
            state.cutSoFar += 1;
            response.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Content-Length': body.length,
            });
            response.write(body.subarray(0, body.length / 2));
            setTimeout(() => response.destroy(), 1_000);
            return;
          }
          state.whole += 1;
          answer(200, { rooms });
        });
      }
    );
    forwarded.on('error', () => response.destroy());
    response.on('close', () => forwarded.destroy());
    if (!upload) {
      request.pipe(forwarded);
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      if (heldRoom && (url.pathname + body.toString()).includes(heldRoom)) {
        forwarded.destroy();
        answer(503, { errcode: 'M_UNKNOWN', error: 'held by the suite' });
        return;
      }
      forwarded.end(body);
    });
  });
  await new Promise((resolve) => {
    server.listen({ port, host: '127.0.0.1' }, () => resolve(undefined));
  });
  gates.push(() => {
    server.close();
    server.closeAllConnections();
    agent.destroy();
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  state.url = `http://127.0.0.1:${address.port}`;
  return state;
};

const newDevice = async (server) => {
  const context = await browser.newContext();
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [server],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  pages.push(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(server)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

/** The Android app, signed in through the gate at `server`. */
const androidApp = async (server) => {
  const devices = await androidDevices(android);
  const phone = devices.find((one) => one.serial() === androidSerial);
  assert.ok(phone, 'the Android device is there');
  gates.push(() => devices.forEach((one) => one.close()));
  const page = await (await phone.webView({ pkg: 'chat.dirac.dev' })).page();
  page.on('pageerror', (error) => errors.push(error.message));
  pages.push(page);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  // The packaged config allows only the rig's homeservers.
  await page.addInitScript((address) => {
    const fetchResource = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href
      );
      const response = await fetchResource(input, init);
      if (url.origin !== window.location.origin || url.pathname !== '/config.json') return response;
      const config = await response.json();
      return Response.json({
        ...config,
        homeserverList: [...(config.homeserverList ?? []), address],
      });
    };
  }, server);
  await page.reload();
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(server)}/`);
  await page.waitForFunction(
    (address) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === address) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    server,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  return page;
};

/** Takes a phone, whose room covers the rail, to its room list. */
const toRail = async (page) => {
  const tab = page.getByTestId('account-tab');
  const reachable = async () =>
    (await tab.isVisible()) && tab.evaluate((button) => !button.closest('[inert]'));
  if (await reachable()) return;
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await eventually(reachable, PATIENCE);
};

const open = async (page, roomId, name) => {
  await page.evaluate((id) => {
    window.location.hash = `#/home/${encodeURIComponent(id)}/`;
  }, roomId);
  await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
};

const dialogOf = (page) => page.getByTestId('verification-dialog');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);

const withRecoveryKey = async (page, recoveryKey) => {
  const verify = signInPrompt(page);
  await verify.locator('input[name="keyInput"]').fill(recoveryKey, PATIENCE);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  const done = page.locator('[data-testid="recovery-dialog"][data-phase="done"]');
  await done.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await done.getByRole('button', { name: 'Done', exact: true }).click();
};

/** Gives whether each of `others`, verified before, showed the request answered here. */
const withEmoji = async (page, verified, others) => {
  await signInPrompt(page).getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
  // A request sent before the other device heard of this one is dropped.
  let askedAgain = false;
  await eventually(async () => {
    const arrived = await inPhase(verified, 'requested')
      .waitFor({ timeout: 8_000 })
      .then(
        () => true,
        () => false
      );
    if (!arrived) {
      await dialogOf(page).getByRole('button', { name: 'Ask Again' }).click();
      askedAgain = true;
    }
    return arrived;
  }, PATIENCE);
  const compare = inPhase(verified, 'compare');
  const choice = inPhase(verified, 'ready').getByTestId('verification-emoji');
  // A request asked again takes the place of the one accepted meanwhile, and
  // is accepted as well.
  const accept = dialogOf(verified).getByRole('button', { name: 'Accept' });
  // A device that hears of a request and of its answer at once shows neither.
  await Promise.all(others.map((other) => inPhase(other, 'requested').waitFor(PATIENCE)));
  let accepted = 0;
  await eventually(async () => {
    if (await compare.or(choice).first().isVisible()) return true;
    await accept.click({ timeout: 1_000 }).then(
      () => {
        accepted += 1;
      },
      () => undefined
    );
    return false;
  }, PATIENCE);
  if (await choice.isVisible()) await choice.click();
  await compare.waitFor(PATIENCE);
  await inPhase(page, 'compare').waitFor(PATIENCE);
  await pressSettled(dialogOf(page).getByRole('button', { name: 'They Match' }));
  await pressSettled(dialogOf(verified).getByRole('button', { name: 'They Match' }));
  await inPhase(page, 'done').getByText('This device is verified').waitFor(PATIENCE);
  await dialogOf(page).getByRole('button', { name: 'Done' }).click();
  await inPhase(verified, 'done').waitFor(PATIENCE);
  await dialogOf(verified).getByRole('button', { name: 'Done' }).click();
  return !askedAgain && accepted === 1;
};

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const encrypted = (name) =>
    outside.createRoom({
      name,
      preset: 'private_chat',
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2', rotation_period_msgs: 1 },
        },
      ],
    });
  const others = [];
  for (let i = 0; i < OTHER_ROOMS; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    others.push(await encrypted(`Archive ${i + 1}`));
  }
  const rooms = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of ROOMS) {
    // eslint-disable-next-line no-await-in-loop
    rooms.push(await encrypted(name));
  }
  const late = await encrypted(LATE);

  // The first device gives the account its recovery and writes in the rooms.
  const firstGate = await gateFor();
  const first = await newDevice(firstGate.url);
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByText('Show', { exact: true }).click(PATIENCE);
  const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  const write = async (roomId, name) => {
    await open(first, roomId, name);
    await say(first, `${name} entry`);
    await first
      .getByTestId('timeline')
      .getByText(`${name} entry`, { exact: true })
      .waitFor(PATIENCE);
    return eventually(async () => {
      const sent = (await outside.latest(roomId)).find(
        (event) => event.type === 'm.room.encrypted'
      );
      return sent?.content.session_id;
    }, PATIENCE);
  };
  const sessions = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, name] of ROOMS.entries()) {
    // eslint-disable-next-line no-await-in-loop
    sessions.push([rooms[index], await write(rooms[index], name)]);
  }
  const version = await eventually(async () => {
    const active = await outside.get('/room_keys/version').catch(() => undefined);
    const backup =
      active &&
      (await outside
        .get(`/room_keys/keys?version=${encodeURIComponent(active.version)}`)
        .catch(() => undefined));
    return sessions.every(([room, id]) => backup?.rooms?.[room]?.sessions?.[id]) && active;
  }, PATIENCE);
  // The key of the last room stays on the first device for now.
  heldRoom = late;
  await write(late, LATE);
  added = extraKeys(version.auth_data.public_key, [...others, ...rooms], ADDED_KEYS);

  /** @type {[string, (page: any, others: any[]) => Promise<boolean | void>][]} */
  const verifications = [
    ['Recovery Key', (page) => withRecoveryKey(page, recoveryKey)],
    ['Emoji', (page, others) => withEmoji(page, first, others)],
  ];
  const watched = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const [method, verify] of verifications) {
    /* eslint-disable no-await-in-loop */
    const onAndroid = androidSerial !== undefined && method === androidMethod;
    const gate = await gateFor(onAndroid ? ANDROID_GATE_PORT : 0);
    const page = await (onAndroid ? androidApp : newDevice)(gate.url);
    if (onAndroid) {
      // Asked once on a fresh install, before or after the device is verified.
      const always = page.getByRole('button', { name: 'Always', exact: true });
      await page.addLocatorHandler(always, () => always.click());
    }
    const verified = watched.map(({ page: other }) => other);
    const shownToAll = await verify(page, verified);
    const start = Date.now();
    await page.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
    const rail = await watchShield(page);
    await toRail(page);
    await openDevices(page, PATIENCE);
    const states = [];
    await eventually(
      async () => {
        // Read before the state: a download that ends in between is no fault.
        const { whole } = gate;
        const state = await keysState(page);
        if (state !== states.at(-1)) states.push(state);
        if (state !== 'complete') return false;
        assert.ok(
          whole > 0 || gate.whole > 0,
          `${method}: the keys showed as complete after ${Date.now() - start} ms, with ${
            gate.cutSoFar
          } downloads of the backup cut and none whole`
        );
        return true;
      },
      { timeout: 300_000, every: 50 }
    );
    console.log(`${method}: every key is here (ms)`, Date.now() - start, JSON.stringify(states));
    assert.ok(gate.cutSoFar > 0);
    await closeDevices(page, PATIENCE);
    // Complete is complete: what was written before is readable.
    // eslint-disable-next-line no-restricted-syntax
    for (const [index, name] of ROOMS.entries()) {
      await open(page, rooms[index], name);
      await page
        .getByTestId('timeline')
        .getByText(`${name} entry`, { exact: true })
        .waitFor({ timeout: 10_000 });
    }
    // A device verified before got the request of this one too, and tells
    // that another device answered it. One that was asked again may have come
    // to it together with its answer, and then there is nothing to close.
    // eslint-disable-next-line no-restricted-syntax
    for (const other of verified) {
      if (method === 'Emoji') {
        const close = dialogOf(other).getByRole('button', { name: 'Close', exact: true });
        if (shownToAll || (await dialogOf(other).count()) > 0) await close.last().click(PATIENCE);
        await dialogOf(other).waitFor({ state: 'detached', ...PATIENCE });
      }
    }
    watched.push({ method, page, rail });
    /* eslint-enable no-await-in-loop */
  }

  // The room whose key only the first device has is open on both when the
  // key reaches the backup.
  const lateEntry = (page) =>
    page.getByTestId('timeline').getByText(`${LATE} entry`, { exact: true });
  await Promise.all(watched.map(({ page }) => open(page, late, LATE)));
  await watched[0].page.waitForTimeout(5_000);
  const unread = await Promise.all(watched.map(({ page }) => lateEntry(page).count()));
  heldRoom = undefined;
  const released = Date.now();
  console.log('Late key: readable before its upload', JSON.stringify(unread));

  // Over time nothing comes back.
  const end = Date.now() + WATCH_MS;
  let readable = false;
  let reloaded = false;
  while (Date.now() < end || !readable) {
    // eslint-disable-next-line no-restricted-syntax
    for (const { method, page } of watched) {
      /* eslint-disable no-await-in-loop */
      await toRail(page);
      await openDevices(page, PATIENCE);
      for (let look = 0; look < 20; look += 1) {
        assert.equal(await keysState(page), 'complete', `${method}: the keys stay complete`);
        await page.waitForTimeout(200);
      }
      await closeDevices(page, PATIENCE);
      await open(page, late, LATE);
      /* eslint-enable no-await-in-loop */
    }
    // eslint-disable-next-line no-await-in-loop
    await watched[0].page.waitForTimeout(15_000);
    if (!readable) {
      // eslint-disable-next-line no-await-in-loop
      const shown = await Promise.all(watched.map(({ page }) => lateEntry(page).count()));
      readable = shown.every((count) => count === 1);
      if (readable) console.log('Late key: readable in place after (ms)', Date.now() - released);
      assert.ok(
        readable || Date.now() - released < 900_000,
        'the message whose key came to the backup later turns readable by itself'
      );
    } else if (!reloaded) {
      reloaded = true;
      // eslint-disable-next-line no-await-in-loop
      await Promise.all(watched.map(({ page }) => page.reload()));
    }
  }
  watched.forEach(({ method, rail }) =>
    assert.deepEqual(rail.shields(), [], `${method}: the rail shows no shield once verified`)
  );
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    const texts = await Promise.all(
      pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    texts.forEach((text) => console.error(['PAGE', text.slice(0, 1500)].join(': ')));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-25);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, minutes: WATCH_MS / 60_000 }));
} finally {
  await browser.close();
  gates.forEach((close) => close());
}
