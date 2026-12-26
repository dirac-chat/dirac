// Writes in encrypted rooms at once in the real app: no message may reach the
// homeserver unencrypted, and no message of a plain room is held for good. A
// sync can list a new room before its encryption event, which reads as "not
// encrypted" until a later sync brings it; here every sync leaves that event
// out, so the app knows a room is encrypted only by asking the homeserver.
// Rooms are made encrypted in the app and by another client of the account;
// one is made in the app while the homeserver's answer to the creation is
// held back and the homeserver still calls the room unencrypted, and its
// message must show while it waits; one is turned encrypted in its settings
// after a message went out unencrypted; in one the homeserver fails to answer
// whether it is encrypted (a refusal, an error, a limit, no answer), and the
// message must wait and then go by itself; in one turning encryption on is
// cut off, and the message must wait until the app has turned it on by
// itself; in one the homeserver refuses to turn it on, and the message must
// say so, also after a reload, and go once it is turned on in the settings. A
// picture sent to an encrypted room goes up encrypted, thumbnail and all, and
// a message in a plain room made a while before goes at once in the clear.
// Needs a homeserver and an account; see the README. ROUNDS sets how many
// rooms of the first two kinds (2 by default).

/* eslint-disable no-await-in-loop, no-restricted-syntax -- one room after another, as a user makes them */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff, png, say } from './support/homeserver.mjs';
import { closeSettings, openRoomSettings } from './support/openSettings.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and a DIRAC_TEST_ACCOUNTS entry are not set');
  process.exit(0);
}
const rounds = Number(process.env.ROUNDS ?? 2);

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
// The suite routes the page's and its workers' requests: the app's media
// service worker is kept out, since WebKit skips routes for the pages it
// controls. WebKit runs in a disposable persistent profile, whose
// IndexedDB stores files (an ephemeral WebKit context refuses them).
const profile = browserName === 'webkit' ? await mkdtemp(join(tmpdir(), 'dirac-efm-')) : '';
const launch = () =>
  engines[browserName]
    ? engines[browserName].launch({ headless: true })
    : chromium.launch({ channel: browserName, headless: true });
const browser = browserName === 'webkit' ? undefined : await launch();

const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];
const ENCRYPTION = 'm.room.encryption';
const ALGORITHM = 'm.megolm.v1.aes-sha2';

/** Takes each room's encryption event out of a sliding sync response, and
 * counts them by room. */
const withoutEncryption = (body, stripped) => {
  Object.entries(body.rooms ?? {}).forEach(([roomId, room]) => {
    ['required_state', 'timeline'].forEach((field) => {
      if (!Array.isArray(room[field])) return;
      const kept = room[field].filter((event) => event?.type !== ENCRYPTION);
      const removed = room[field].length - kept.length;
      if (removed) stripped.set(roomId, (stripped.get(roomId) ?? 0) + removed);
      // eslint-disable-next-line no-param-reassign
      room[field] = kept;
    });
  });
};

const run = async (context, page) => {
  const me = await device(homeserver, accounts[0]);
  await keepLinkPreviewsOff(page);
  // The backend in a dedicated worker, whose requests the browser lets the
  // suite see; a shared worker's it does not.
  await context.addInitScript(() => {
    delete window.SharedWorker;
  });
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  // Encryption events left out of the sync, by room.
  const stripped = new Map();
  await context.route(
    (url) => url.pathname.endsWith('/sync') && url.pathname.includes('/_matrix/client/'),
    async (route) => {
      // A sync is a long poll the homeserver may hold for its whole 30 s:
      // longer than Playwright waits for a fetch by default.
      const response = await route.fetch({ timeout: 90_000 }).catch(() => undefined);
      if (!response) {
        await route.abort().catch(() => {});
        return;
      }
      const body = await response.json().catch(() => undefined);
      if (!body || typeof body !== 'object') {
        await route.fulfill({ response });
        return;
      }
      withoutEncryption(body, stripped);
      await route.fulfill({ response, json: body });
    }
  );
  // Every event the app sends, as it went over the wire: counted when it is
  // sent, its event ID added when the answer comes.
  const sends = [];
  await context.route(
    (url) => /\/_matrix\/client\/v3\/rooms\/[^/]+\/send\/[^/]+\/[^/]+$/.test(url.pathname),
    async (route) => {
      const [, roomId, type] = new URL(route.request().url()).pathname.match(
        /\/rooms\/([^/]+)\/send\/([^/]+)\//
      );
      const sent = {
        roomId: decodeURIComponent(roomId),
        type: decodeURIComponent(type),
        body: route.request().postData() ?? '',
        eventId: undefined,
      };
      sends.push(sent);
      const response = await route.fetch();
      const json = await response.json().catch(() => ({}));
      sent.eventId = json.event_id;
      await route.fulfill({ response, json });
    }
  );
  // Rooms the homeserver is made to call unencrypted for a while, and rooms
  // it fails to answer for, with how, in turn.
  const calledPlain = new Set();
  const failing = new Map();
  // Rooms whose writes of their encryption are lost on the way ('lose') or
  // refused ('refuse').
  const writes = new Map();
  // A room this account just made is asked about by its whole state.
  const wholeState = (url) => /\/rooms\/[^/]+\/state$/.test(url.pathname);
  await context.route(
    (url) => url.pathname.includes(`/state/${ENCRYPTION}`) || wholeState(url),
    async (route) => {
      const roomId = decodeURIComponent(
        new URL(route.request().url()).pathname.match(/\/rooms\/([^/]+)\/state/)[1]
      );
      if (route.request().method() === 'PUT') {
        const write = writes.get(roomId);
        if (write === 'lose') await route.abort();
        else if (write === 'refuse') {
          await route.fulfill({
            status: 403,
            json: { errcode: 'M_FORBIDDEN', error: 'You may not.' },
          });
        } else await route.fallback();
        return;
      }
      const failure = failing.get(roomId)?.shift();
      if (failure === 'refuse') {
        // A refusal, which the queue once took as final.
        await route.fulfill({
          status: 403,
          json: { errcode: 'M_FORBIDDEN', error: 'You may not.' },
        });
        return;
      }
      if (failure === 'error') {
        await route.fulfill({ status: 500, json: { errcode: 'M_UNKNOWN', error: 'Down.' } });
        return;
      }
      if (failure === 'limit') {
        await route.fulfill({
          status: 429,
          json: { errcode: 'M_LIMIT_EXCEEDED', error: 'Slow down.', retry_after_ms: 500 },
        });
        return;
      }
      if (failure === 'lost') {
        await route.abort('timedout');
        return;
      }
      if (!calledPlain.has(roomId)) {
        await route.fallback();
        return;
      }
      if (wholeState(new URL(route.request().url()))) {
        // Only what comes first: the creation and the join.
        const response = await route.fetch();
        const state = await response.json();
        await route.fulfill({
          response,
          json: state.filter(
            ({ type, state_key: key, sender }) =>
              type === 'm.room.create' || (type === 'm.room.member' && key === sender)
          ),
        });
        return;
      }
      await route.fulfill({
        status: 404,
        json: { errcode: 'M_NOT_FOUND', error: 'Event not found.' },
      });
    }
  );

  // Every file the app uploads: its type and whether its bytes are a PNG.
  const uploads = [];
  await context.route(
    (url) => /\/_matrix\/(client\/v1\/)?media\/v3\/upload$/.test(url.pathname),
    async (route) => {
      const body = route.request().postDataBuffer() ?? Buffer.alloc(0);
      uploads.push({
        type: (await route.request().headerValue('content-type')) ?? '',
        png: body.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      });
      await route.fallback();
    }
  );
  // A plain room made by another client now, written in once its settle time
  // is long over.
  const openName = `Open ${Date.now().toString(36)}`;
  const openRoom = await me.createRoom({ name: openName, preset: 'private_chat' });

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);

  const composer = page.locator('[data-editable-name="RoomInput"]');
  const title = page.getByTestId('room-title');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const question = page.getByTestId('settings-question');
  /** Turns encryption on in the settings of the room on screen, which stay open. */
  const turnOnEncryption = async () => {
    const settings = await openRoomSettings(page, 'Access', PATIENCE);
    await settings.getByRole('switch', { name: 'Encryption' }).click(PATIENCE);
    await question.getByRole('button', { name: 'Turn on encryption' }).click(PATIENCE);
  };
  // Each message checked: its room, its words, and how many sends there
  // were before it.
  const written = [];
  // Rooms written in before their creation returned.
  const early = [];
  const write = async (roomId, words) => {
    written.push({ roomId, words, after: sends.length });
    await say(page, words);
  };
  /** Opens the form for a new room, named, with encryption on or off. */
  const createForm = async (name, encrypted) => {
    await page.getByTestId('home-tab').click(PATIENCE);
    await page.getByRole('button', { name: 'Add a room' }).click(PATIENCE);
    await page.getByText('Create Room', { exact: true }).first().click(PATIENCE);
    await page.getByLabel('Name', { exact: true }).fill(name);
    // It is on from the start.
    const encryption = page.getByRole('switch', { name: 'Encrypt the messages' });
    assert.equal(await encryption.getAttribute('aria-checked'), 'true');
    if ((await encryption.getAttribute('aria-checked')) !== String(encrypted)) {
      await encryption.click();
    }
    assert.equal(await encryption.getAttribute('aria-checked'), String(encrypted));
  };
  const openedRoom = () => decodeURIComponent(page.url().match(/(![^/]+)/)[1]);
  // The first room made encrypted in the app, where a held message moves.
  let sealed;

  for (let round = 0; round < rounds; round += 1) {
    // Made in the app: it opens, and the first words go as soon as there is
    // a composer.
    const name = `Sealed ${Date.now().toString(36)}-${round}`;
    await createForm(name, true);
    await button('Create room').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await write(openedRoom(), `first words ${round}`);
    sealed ??= { roomId: openedRoom(), name };

    // Made by another client of the account: opened from the list as soon
    // as it shows.
    const elsewhere = `Sealed elsewhere ${Date.now().toString(36)}-${round}`;
    const roomId = await me.createRoom({
      name: elsewhere,
      preset: 'private_chat',
      initial_state: [{ type: ENCRYPTION, state_key: '', content: { algorithm: ALGORITHM } }],
    });
    await page.getByTestId('home-tab').click(PATIENCE);
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(elsewhere, { exact: true })
      .click(PATIENCE);
    await title.getByText(elsewhere, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await write(roomId, `first words elsewhere ${round}`);
  }

  // Made in the app while the homeserver's answer to the creation is held
  // back: the room is listed, the homeserver still calls it unencrypted, and
  // it is written in from the list. The message waits for the creation.
  {
    const name = `Sealed held ${Date.now().toString(36)}`;
    /** @type {(value?: unknown) => void} */
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    let made;
    const created = new Promise((resolve) => {
      made = resolve;
    });
    await context.route(
      (url) => url.pathname.endsWith('/createRoom'),
      async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        calledPlain.add(json.room_id);
        made(json.room_id);
        await held;
        calledPlain.delete(json.room_id);
        await route.fulfill({ response, json });
      },
      { times: 1 }
    );
    await createForm(name, true);
    await button('Create room').click();
    // Bounded: a creation the route never saw fails here, by name.
    const roomId = await Promise.race([
      created,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('the held creation never reached its route')), 60_000);
      }),
    ]).catch((error) => {
      release();
      throw error;
    });
    // The box waits for the answer too; closing it does not stop the creation.
    await button('Cancel').click();
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await write(roomId, 'held words');
    // The message is taken and shown while it waits.
    await page.getByText('held words', { exact: true }).waitFor(PATIENCE);
    await new Promise((resolve) => {
      setTimeout(resolve, 3000);
    });
    // Checked at the end, so that the steps after it run as well.
    if (sends.some((sent) => sent.roomId === roomId)) early.push(roomId);
    assert.ok(
      await page.getByText('held words', { exact: true }).isVisible(),
      'the waiting message is not shown'
    );
    release();
  }

  // Made by another client, and the homeserver refuses to answer whether it
  // is encrypted: the message stays, still sending, nothing goes out until it
  // answers, and then the message goes by itself, with nothing clicked.
  {
    const name = `Sealed unanswered ${Date.now().toString(36)}`;
    const roomId = await me.createRoom({
      name,
      preset: 'private_chat',
      initial_state: [{ type: ENCRYPTION, state_key: '', content: { algorithm: ALGORITHM } }],
    });
    failing.set(roomId, ['refuse', 'error', 'limit', 'lost']);
    await page.getByTestId('home-tab').click(PATIENCE);
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await write(roomId, 'unanswered words');
    // Still sending, as the app tries again by itself: no failure.
    const sending = page.locator('[data-send-state="sending"]');
    await sending.getByText(/^Sending…/).waitFor(PATIENCE);
    await page.getByText('unanswered words', { exact: true }).waitFor(PATIENCE);
    const failed = page.locator('[data-send-state="failed"]');
    assert.equal(await failed.count(), 0, 'a message tried again by itself shows as failed');
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId),
      'a message went out before the homeserver answered for its room'
    );
    // The queue tries again by itself, sooner than for other failures,
    // through each failure in turn.
    await eventually(
      () =>
        sends.some(
          (sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      { timeout: 120_000 }
    );
    assert.deepEqual(failing.get(roomId), [], 'it went before every failure was answered');
    await sending.waitFor({ state: 'detached', ...PATIENCE });
    assert.equal(await failed.count(), 0, 'a message that went by itself shows as failed');
  }

  // Turned encrypted in its settings after a message went out unencrypted,
  // and written in at once.
  {
    const name = `Sealed later ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create room').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    await say(page, 'still open words');
    await eventually(
      () => sends.some((sent) => sent.roomId === roomId && sent.type === 'm.room.message'),
      PATIENCE
    );
    await turnOnEncryption();
    await eventually(
      async () =>
        (
          await me
            .get(`/rooms/${encodeURIComponent(roomId)}/state/${ENCRYPTION}/`)
            .catch(() => ({}))
        ).algorithm === ALGORITHM,
      PATIENCE
    );
    await question.waitFor({ state: 'detached', ...PATIENCE });
    await closeSettings(page, PATIENCE);
    await write(roomId, 'later words');
  }

  // Turned encrypted in its settings, but the write never reaches the
  // homeserver: the message written next waits, never sent in the clear, and
  // the app writes the encryption again by itself; once the homeserver takes
  // it, the message goes encrypted, with nothing clicked.
  {
    const name = `Sealed cut off ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create room').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    writes.set(roomId, 'lose');
    await turnOnEncryption();
    // The write failed without an answer.
    await question.getByRole('alert').waitFor(PATIENCE);
    await question.getByRole('button', { name: 'Cancel' }).click();
    await question.waitFor({ state: 'detached', ...PATIENCE });
    await closeSettings(page, PATIENCE);
    await write(roomId, 'cut off words');
    await page
      .locator('[data-send-state="sending"]')
      .getByText(/^Sending…/)
      .waitFor(PATIENCE);
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId && sent.body.includes('cut off words')),
      'a message went out in the clear while encryption was being turned on'
    );
    writes.delete(roomId);
    await eventually(
      () =>
        sends.some(
          (sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      { timeout: 120_000 }
    );
  }

  // The homeserver refuses to turn encryption on after a write that was cut
  // off: the message says so, also after a reload, and is never sent in the
  // clear; once encryption is turned on in the settings, it goes encrypted.
  {
    const name = `Sealed refused ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create room').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    writes.set(roomId, 'lose');
    await turnOnEncryption();
    await question.getByRole('alert').waitFor(PATIENCE);
    writes.set(roomId, 'refuse');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await question.waitFor({ state: 'detached', ...PATIENCE });
    await closeSettings(page, PATIENCE);
    await write(roomId, 'refused words');
    const refusedText = page.getByText(
      'Failed to send. A room admin needs to turn on encryption. Dirac will then send this automatically.',
      { exact: true }
    );
    await refusedText.waitFor(PATIENCE);
    await page.reload();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await refusedText.waitFor(PATIENCE);
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId && sent.body.includes('refused words')),
      'a message went out in the clear in a room that must be encrypted'
    );
    writes.delete(roomId);
    // A second tab of the app is open while the message waits: one backend
    // sends for the account, and the message goes once.
    const second = await context.newPage();
    await second.goto(`${base}/`);
    await turnOnEncryption();
    await eventually(
      async () =>
        (
          await me
            .get(`/rooms/${encodeURIComponent(roomId)}/state/${ENCRYPTION}/`)
            .catch(() => ({}))
        ).algorithm === ALGORITHM,
      PATIENCE
    );
    await question.waitFor({ state: 'detached', ...PATIENCE });
    await closeSettings(page, PATIENCE);
    await eventually(
      () =>
        sends.some(
          (sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      { timeout: 120_000 }
    );
    await refusedText.waitFor({ state: 'hidden', ...PATIENCE });
    await new Promise((resolve) => {
      setTimeout(resolve, 3000);
    });
    assert.equal(
      sends.filter((sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted').length,
      1,
      'the waiting message went more than once'
    );
    await second.close();
  }

  // A picture in the first encrypted room: everything uploaded for it goes
  // up encrypted, never the PNG's own bytes.
  {
    await page
      .locator(`[data-room-id="${sealed.roomId}"]`)
      .getByText(sealed.name, { exact: true })
      .click(PATIENCE);
    await title.getByText(sealed.name, { exact: true }).waitFor(PATIENCE);
    const before = uploads.length;
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (
      await chooser
    ).setFiles({ name: 'sealed.png', mimeType: 'image/png', buffer: png(320, [30, 90, 160]) });
    await page.getByText('sealed.png').first().waitFor(PATIENCE);
    written.push({ roomId: sealed.roomId, words: 'sealed picture', after: sends.length });
    await composer.click();
    await page.keyboard.type('sealed picture');
    await page.keyboard.press('Enter');
    await eventually(() => uploads.length > before, PATIENCE);
    await eventually(
      () =>
        sends.some(
          (sent) =>
            sent.roomId === sealed.roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      PATIENCE
    );
    const sent = uploads.slice(before);
    assert.ok(
      sent.every((upload) => !upload.png && !upload.type.startsWith('image/')),
      `a file went up unencrypted: ${JSON.stringify(sent)}`
    );
  }

  // A plain room made long enough ago: its message goes at once, in the
  // clear, never held.
  {
    await page.getByTestId('home-tab').click(PATIENCE);
    await page
      .locator(`[data-room-id="${openRoom}"]`)
      .getByText(openName, { exact: true })
      .click(PATIENCE);
    await title.getByText(openName, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const before = sends.length;
    await say(page, 'open words');
    await eventually(
      () =>
        sends
          .slice(before)
          .some(
            (sent) => sent.roomId === openRoom && sent.type === 'm.room.message' && sent.eventId
          ),
      { timeout: 10_000 }
    );
    assert.ok(
      !(await page
        .getByText(
          /^(Sending…|Waiting for your homeserver|Not sent yet|Retrying now|Failed to send)/
        )
        .isVisible()),
      'a plain message was held'
    );
    await me.post(`/rooms/${encodeURIComponent(openRoom)}/leave`, {});
  }

  // What went over the wire and what the homeserver holds of each message.
  const inClear = [];
  for (const { roomId, words, after } of written) {
    const sent = await eventually(
      () =>
        sends
          .slice(after)
          .find(
            (each) =>
              each.eventId &&
              each.roomId === roomId &&
              (each.type === 'm.room.encrypted' || each.body.includes(words))
          ),
      PATIENCE
    );
    assert.ok(sent.eventId, `the homeserver took no event for "${words}"`);
    const held = await me.get(
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(sent.eventId)}`
    );
    // Every attempt counts, also one the homeserver did not take.
    const attemptedInClear = sends
      .slice(after)
      .some(
        (each) =>
          each.roomId === roomId && each.type !== 'm.room.encrypted' && each.body.includes(words)
      );
    if (attemptedInClear || sent.type !== 'm.room.encrypted' || held.type !== 'm.room.encrypted')
      inClear.push(words);
    else assert.ok(!sent.body.includes(words), `"${words}" in clear in an encrypted event`);
    // The sync did leave the room's encryption out.
    await eventually(() => (stripped.get(roomId) ?? 0) > 0, PATIENCE).catch(() => {
      throw new Error(`no encryption event was left out for ${roomId}`);
    });
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      messages: written.length,
      inClear: inClear.length,
      early: early.length,
    })
  );
  assert.deepEqual(
    inClear,
    [],
    `${inClear.length} of ${written.length} messages went out in clear`
  );
  assert.deepEqual(early, [], 'a message went out before its room was created');
  for (const roomId of new Set(written.map((each) => each.roomId))) {
    await me.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {});
  }
};

const context =
  browserName === 'webkit'
    ? await webkit.launchPersistentContext(profile, { headless: true, serviceWorkers: 'block' })
    : await browser.newContext({ serviceWorkers: 'block' });
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
try {
  await run(context, page);
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(consoleLines.slice(-30).join('\n'));
  throw error;
} finally {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
  await context.close();
  await browser?.close();
  if (profile) await rm(profile, { recursive: true, force: true });
}
