// Drives a restore of a large key backup that the page reloads in the middle
// of, in the real app against a real homeserver, with the large backup of
// the `backup-restore-large` suite: 20,000 more keys spread over sixty other
// rooms of the account and the rooms written in. Once the restore has
// stored more than half the keys, the page reloads. The restore then goes
// on where it was: the backup is downloaded again, but the rooms whose keys
// were all stored are not read again, so its progress does not climb
// through the keys done before. It ends by itself, every room written in is
// readable on its first visit, and a reload afterwards starts no third
// restore. It needs what the `app` suite needs, and an account that has
// never used encryption; see the README.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  waitForLinkPreviewsOff,
  say,
  signInPrompt,
} from './support/homeserver.mjs';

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
/** How many keys the suite adds to the backup. */
const ADDED_KEYS = 20_000;
/** How many other rooms of the account they are spread over. */
const OTHER_ROOMS = 60;
/** How long a first visit may take to show the room readable. */
const FIRST_VISIT = 15_000;
const ROOMS = ['Harbor Log 1', 'Harbor Log 2', 'Harbor Log 3', 'Harbor Log 4'];
const UNREADABLE =
  /does not (yet )?have the room key|predates this login|could not be decrypted|Looking for the room key/;

const errors = [];
const consoleLines = [];
const pages = [];

const unpadded = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const publicBytes = (key) => key.export({ format: 'der', type: 'spki' }).subarray(-32);
const X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/**
 * Backup entries for `count` new Megolm sessions spread over `rooms`,
 * encrypted to the backup's `publicKey` as the spec's
 * `m.megolm_backup.v1.curve25519-aes-sha2` says, keyed by room.
 */
const extraKeys = (publicKey, rooms, count) => {
  const backupKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_PREFIX, Buffer.from(publicKey, 'base64')]),
    format: 'der',
    type: 'spki',
  });
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: backupKey });
  const keys = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(1), Buffer.alloc(0), 80));
  const [aesKey, macKey, iv] = [keys.subarray(0, 32), keys.subarray(32, 64), keys.subarray(64)];
  const sessionData = (plaintext) => {
    const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
    return {
      ephemeral: unpadded(publicBytes(ephemeral.publicKey)),
      ciphertext: unpadded(Buffer.concat([cipher.update(plaintext), cipher.final()])),
      // The MAC of the scheme covers an empty message.
      mac: unpadded(crypto.createHmac('sha256', macKey).digest().subarray(0, 8)),
    };
  };
  const senderKey = unpadded(publicBytes(crypto.generateKeyPairSync('x25519').publicKey));
  const claimed = unpadded(publicBytes(crypto.generateKeyPairSync('ed25519').publicKey));
  const entries = {};
  for (let i = 0; i < count; i += 1) {
    // An exported session: version 1, index 0, a ratchet, its signing key,
    // whose public half is the session's ID.
    const signing = publicBytes(crypto.generateKeyPairSync('ed25519').publicKey);
    const exported = Buffer.concat([
      Buffer.from([1, 0, 0, 0, 0]),
      crypto.randomBytes(128),
      signing,
    ]);
    const room = rooms[i % rooms.length];
    entries[room] ??= { sessions: {} };
    entries[room].sessions[unpadded(signing)] = {
      first_message_index: 0,
      forwarded_count: 0,
      is_verified: false,
      session_data: sessionData(
        JSON.stringify({
          algorithm: 'm.megolm.v1.aes-sha2',
          sender_key: senderKey,
          session_key: unpadded(exported),
          sender_claimed_keys: { ed25519: claimed },
          forwarding_curve25519_key_chain: [],
        })
      ),
    };
  }
  return entries;
};

/**
 * A gate in front of the homeserver, for the second device: the whole
 * backup it downloads carries the added keys before the real ones, and
 * every room key of a single room or message is refused, so that the rooms
 * are readable only through the restore.
 */
let added = {};
const downloads = [];
/**
 * While set, the gate holds its answer to a download of the whole backup
 * until the suite lets it go, so that the status is open before the
 * restore after the reload goes on.
 */
let holding;
let asked = 0;
/** The restore's checks of the backup's version, and those failed once. */
const REFUSED_CHECKS = [];
let checks = 0;
const upstreamAgent = new http.Agent();
const gate = http.createServer((request, response) => {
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
  if (request.method === 'GET' && url.pathname.includes('/room_keys/keys/')) {
    answer(404, { errcode: 'M_NOT_FOUND', error: 'refused by the suite' });
    return;
  }
  if (
    request.method === 'GET' &&
    /\/room_keys\/version\/[^/]+$/.test(url.pathname) &&
    downloads.length > 0
  ) {
    checks += 1;
    if (REFUSED_CHECKS.includes(checks)) {
      answer(503, { errcode: 'M_UNKNOWN', error: 'refused once by the suite' });
      return;
    }
  }
  const upstream = new URL(homeserver);
  const forwarded = http.request(
    {
      agent: upstreamAgent,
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
        const real = JSON.parse(Buffer.concat(chunks).toString()).rooms;
        const rooms = {};
        Object.entries(added).forEach(([room, { sessions }]) => {
          rooms[room] = { sessions: { ...sessions } };
        });
        Object.entries(real).forEach(([room, { sessions }]) => {
          rooms[room] ??= { sessions: {} };
          Object.assign(rooms[room].sessions, sessions);
        });
        const send = () => {
          downloads.push(Date.now());
          answer(200, { rooms });
        };
        asked += 1;
        if (holding) holding.then(send);
        else send();
      });
    }
  );
  forwarded.on('error', () => response.destroy());
  response.on('close', () => forwarded.destroy());
  request.pipe(forwarded);
});
await new Promise((resolve) => {
  gate.listen({ port: 0, host: '127.0.0.1' }, () => resolve(undefined));
});
const gated = `http://127.0.0.1:${
  /** @type {import('node:net').AddressInfo} */ (gate.address()).port
}`;

/**
 * A browser of its own: to the homeserver, or to `server`, another device of
 * the account.
 */
const newDevice = async (server = homeserver) => {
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
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  return page;
};

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const encryption = (rotation) => [
    {
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2', ...rotation },
    },
  ];
  // The other rooms first, so that the rooms written in are at the top of
  // the room list.
  const others = [];
  for (let i = 0; i < OTHER_ROOMS; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const room = await outside.createRoom({
      name: `Archive ${i + 1}`,
      preset: 'private_chat',
      initial_state: encryption({}),
    });
    others.push(room);
  }
  const rooms = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const name of ROOMS) {
    // A key per message, as a busy room has many.
    // eslint-disable-next-line no-await-in-loop
    const room = await outside.createRoom({
      name,
      preset: 'private_chat',
      initial_state: encryption({ rotation_period_msgs: 1 }),
    });
    rooms.push(room);
  }
  // A room opens from its row, or by its address when the list has not
  // shown the row yet.
  const open = async (page, index) => {
    const row = page
      .locator(`[data-room-id="${rooms[index]}"]:not([data-testid])`)
      .getByText(ROOMS[index], { exact: true });
    if (await row.isVisible()) await row.click();
    else {
      await page.evaluate((roomId) => {
        window.location.hash = `#/home/${encodeURIComponent(roomId)}/`;
      }, rooms[index]);
    }
    await page.getByTestId('room-title').getByText(ROOMS[index], { exact: true }).waitFor(PATIENCE);
    await waitForLinkPreviewsOff(page, PATIENCE);
  };

  // The first device gives the account its recovery, writes in the rooms,
  // waits until the backup holds their keys, and closes.
  const first = await newDevice();
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  await setup.getByText('Show', { exact: true }).click(PATIENCE);
  const recoveryKey = (await setup.getByTestId('recovery-key').innerText()).trim();
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click();
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, name] of ROOMS.entries()) {
    // eslint-disable-next-line no-await-in-loop
    await open(first, index);
    for (let entry = 0; entry < 2; entry += 1) {
      const text = `${name} entry ${entry}`;
      // eslint-disable-next-line no-await-in-loop
      await say(first, text);
      // eslint-disable-next-line no-await-in-loop
      await first.getByTestId('timeline').getByText(text, { exact: true }).waitFor(PATIENCE);
    }
  }
  // The backup can contain unused sessions. Wait for the keys of the
  // messages the homeserver actually received before closing the writer.
  const required = await Promise.all(
    rooms.map(async (room) => {
      const sessions = await eventually(async () => {
        const events = await outside.latest(room);
        const ids = events
          .filter((event) => event.type === 'm.room.encrypted' && event.sender === outside.userId)
          .map((event) => event.content.session_id);
        return ids.length === 2 && ids.every(Boolean) && ids;
      }, PATIENCE);
      return { room, sessions };
    })
  );
  const version = await eventually(async () => {
    const active = await outside.get('/room_keys/version').catch(() => undefined);
    if (!active) return undefined;
    const backup = await outside
      .get(`/room_keys/keys?version=${encodeURIComponent(active.version)}`)
      .catch(() => undefined);
    return (
      required.every(({ room, sessions }) =>
        sessions.every((id) => backup?.rooms?.[room]?.sessions?.[id]?.first_message_index === 0)
      ) && active
    );
  }, PATIENCE);
  const { public_key: publicKey } = version.auth_data;
  added = extraKeys(publicKey, [...others, ...rooms], ADDED_KEYS);
  await first.context().close();

  // The second device verifies with the Recovery Key and restores the
  // backup by itself.
  const second = await newDevice(gated);
  const verify = signInPrompt(second);
  await verify.locator('input[name="keyInput"]').waitFor(PATIENCE);
  await verify.locator('input[name="keyInput"]').fill(recoveryKey);
  await verify.getByRole('button', { name: 'Verify', exact: true }).click();
  const completed = second.locator('[data-testid="recovery-dialog"][data-phase="done"]');
  await completed.getByText('This device is verified.', { exact: false }).waitFor(PATIENCE);
  await completed.getByRole('button', { name: 'Done', exact: true }).click();
  await eventually(async () => downloads.length > 0, PATIENCE);
  const loading = second.locator('[data-testid="recovery-tab"][data-need="keys"]');

  // The keys stored so far, as the Message Keys dialog shows them.
  const storedNow = async () => {
    const text = await second
      .getByTestId('message-keys-dialog')
      .innerText({ timeout: 1000 })
      .catch(() => '');
    const restoring = /Restoring:\s*\d+%\s*([\d,]+)\s*\//.exec(text);
    return restoring ? Number(restoring[1].replace(/,/g, '')) : undefined;
  };
  const openStatus = async () => {
    if ((await second.getByTestId('message-keys-dialog').count()) > 0) return;
    await loading.click({ timeout: 2000 }).catch(() => undefined);
  };
  let before = 0;
  await eventually(
    async () => {
      await openStatus();
      before = (await storedNow()) ?? before;
      return before > ADDED_KEYS / 2;
    },
    { timeout: 300_000, every: 100 }
  );
  console.log('Resume: reloading with keys stored', before);
  /** @type {() => void} */
  let release = () => {};
  holding = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  await second.reload();
  await eventually(async () => asked > 1, PATIENCE);
  // The status is opened while the backup's answer waits; then it is sent.
  await eventually(async () => {
    await openStatus();
    return (await second.getByTestId('message-keys-dialog').count()) > 0;
  }, PATIENCE);
  holding = undefined;
  release();
  await eventually(async () => downloads.length > 1, PATIENCE);
  const seen = [];
  await eventually(
    async () => {
      if ((await loading.count()) === 0) return true;
      await openStatus();
      const stored = await storedNow();
      if (stored !== undefined) seen.push(stored);
      return false;
    },
    { timeout: 300_000, every: 100 }
  );
  await second.keyboard.press('Escape');
  console.log('Resume: progress after the reload', JSON.stringify(seen.slice(0, 12)));
  const climbed = seen.filter((stored) => stored > 1000 && stored < before / 2);
  assert.deepEqual(climbed, [], 'the restore did not start over after the reload');
  assert.ok(seen.length > 0, 'the restore showed its progress after the reload');
  // The status ends by itself. If it does not, what it says is printed, so
  // that a run that meets it leaves its state behind.
  await eventually(async () => (await loading.count()) === 0, {
    timeout: 300_000,
    every: 500,
  }).catch(async () => {
    const tab = second.getByTestId('recovery-tab');
    const state = {
      need: await tab.getAttribute('data-need', { timeout: 1000 }).catch(() => null),
      keys: await tab.getAttribute('data-keys', { timeout: 1000 }).catch(() => null),
    };
    await tab.click({ timeout: 2000 }).catch(() => undefined);
    const dialog = await second
      .getByTestId('message-keys-dialog')
      .innerText({ timeout: 2000 })
      .catch(() => '');
    assert.fail(
      `the message keys status stayed after the restore: ${JSON.stringify(state)} ${dialog.replace(
        /\s+/g,
        ' '
      )}`
    );
  });
  console.log('Resume: restore over after the download (ms)', Date.now() - downloads[0]);

  // Each room, opened for the first time, is readable on that visit.
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, name] of ROOMS.entries()) {
    const start = Date.now();
    // eslint-disable-next-line no-await-in-loop
    await open(second, index);
    const timeline = second.getByTestId('timeline');
    const entries = timeline.getByText(new RegExp(`^${name} entry `));
    // eslint-disable-next-line no-await-in-loop
    await entries.or(timeline.getByText(UNREADABLE)).first().waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => (await entries.count()) === 2, { timeout: FIRST_VISIT }).catch(
      () => {
        assert.fail(
          `${name} is still unreadable ${FIRST_VISIT} ms into its first visit after the restore`
        );
      }
    );
    console.log('Resume: first visit readable (ms)', name, Date.now() - start);
  }
  assert.equal(downloads.length, 2, 'the backup is downloaded once more after the reload');

  // Restored, it is not restored again after a reload.
  await second.reload();
  await second.getByTestId('account-tab').waitFor(PATIENCE);
  await second.waitForTimeout(15_000);
  assert.equal(downloads.length, 2, 'no third restore after a reload');
  assert.equal(await loading.count(), 0, 'no message keys status after a reload');
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    const texts = await Promise.all(
      pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', texts[index].slice(0, 1500)].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-25);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(JSON.stringify({ browser: browserName, rooms: ROOMS.length, addedKeys: ADDED_KEYS }));
} finally {
  await browser.close();
  gate.close();
  gate.closeAllConnections();
  upstreamAgent.destroy();
}
