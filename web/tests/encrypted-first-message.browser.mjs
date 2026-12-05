// Writes in encrypted rooms at once in the real app: no message may reach the
// homeserver unencrypted. A sync can list a new room before its encryption
// event, which reads as "not encrypted" until a later sync brings it; here
// every sync leaves that event out, so the app knows a room is encrypted only
// by asking the homeserver. Rooms are made encrypted in the app and by another
// client of the account; one is made in the app while the homeserver's answer
// to the creation is held back and the homeserver still calls the room
// unencrypted, and its message must show while it waits; one is turned
// encrypted in its settings after a message went out unencrypted; in one the
// homeserver fails to answer whether it is encrypted, and the message must
// stay with Retry until it can; in one turning encryption on is cut off, and
// the message must wait until it is on; in one more, the held message still
// offers its ways out after a reload, and moves to an encrypted room's
// composer, where a reload keeps it. Needs a homeserver and an account; see the
// README. ROUNDS sets how many rooms of the first two kinds (2 by default).

/* eslint-disable no-await-in-loop, no-restricted-syntax -- one room after another, as a user makes them */

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, say } from './support/homeserver.mjs';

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
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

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
  // it fails to answer for.
  const calledPlain = new Set();
  const failing = new Set();
  // Rooms whose writes of their encryption are lost on the way ('lose') or
  // refused ('refuse').
  const writes = new Map();
  await context.route(
    (url) => url.pathname.includes(`/state/${ENCRYPTION}`),
    async (route) => {
      const roomId = decodeURIComponent(
        new URL(route.request().url()).pathname.match(/\/rooms\/([^/]+)\/state\//)[1]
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
      if (failing.has(roomId)) {
        // A refusal, which the queue used to take as final.
        await route.fulfill({
          status: 403,
          json: { errcode: 'M_FORBIDDEN', error: 'You may not.' },
        });
        return;
      }
      if (!calledPlain.has(roomId)) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 404,
        json: { errcode: 'M_NOT_FOUND', error: 'Event not found.' },
      });
    }
  );

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.getByTestId('home-tab').waitFor(PATIENCE);
  // The first encrypted room the account opens asks about link previews: a
  // user answers and goes on writing.
  await page.addLocatorHandler(
    page.getByText('Show link previews here?', { exact: true }),
    async () => {
      await page.getByRole('button', { name: 'Keep off', exact: true }).click();
    }
  );

  const composer = page.locator('[data-editable-name="RoomInput"]');
  const title = page.getByTestId('room-title');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const tile = (name) => page.getByText(name, { exact: true }).locator('xpath=../..');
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
    await page.getByText('Create Room', { exact: true }).first().click(PATIENCE);
    await page.locator('input[name="nameInput"]').fill(name);
    const encryption = page
      .getByText('End-to-End Encryption', { exact: true })
      .locator('xpath=../..')
      .getByRole('switch');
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
    await button('Create').click();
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
    await button('Create').click();
    const roomId = await created;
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
  // is encrypted: the message stays with Retry, nothing goes out until it
  // answers, and then the message goes by itself, with nothing clicked.
  {
    const name = `Sealed unanswered ${Date.now().toString(36)}`;
    const roomId = await me.createRoom({
      name,
      preset: 'private_chat',
      initial_state: [{ type: ENCRYPTION, state_key: '', content: { algorithm: ALGORITHM } }],
    });
    failing.add(roomId);
    await page.getByTestId('home-tab').click(PATIENCE);
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await write(roomId, 'unanswered words');
    // Failed, with Retry; the row says how long the queue waits before it
    // tries again by itself, or "Failed to send" when it does not know.
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor(PATIENCE);
    await page.getByText('unanswered words', { exact: true }).waitFor(PATIENCE);
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId),
      'a message went out before the homeserver answered for its room'
    );
    failing.delete(roomId);
    // Retry is never clicked: the queue tries again by itself, 5, 10, then
    // 30 seconds after each failure.
    await eventually(
      () =>
        sends.some(
          (sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      { timeout: 120_000 }
    );
    await retry.waitFor({ state: 'hidden', ...PATIENCE });
  }

  // Turned encrypted in its settings after a message went out unencrypted,
  // and written in at once.
  {
    const name = `Sealed later ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    await say(page, 'still open words');
    await eventually(
      () => sends.some((sent) => sent.roomId === roomId && sent.type === 'm.room.message'),
      PATIENCE
    );
    await button('More options').click();
    await button('Room Settings').click();
    await tile('Room Encryption').getByRole('button', { name: 'Enable' }).click();
    await button('Enable E2E Encryption').click();
    await eventually(
      async () =>
        (
          await me
            .get(`/rooms/${encodeURIComponent(roomId)}/state/${ENCRYPTION}/`)
            .catch(() => ({}))
        ).algorithm === ALGORITHM,
      PATIENCE
    );
    await page.keyboard.press('Escape');
    await tile('Room Encryption').waitFor({ state: 'hidden', ...PATIENCE });
    await write(roomId, 'later words');
  }

  // Turned encrypted in its settings, but the write never reaches the
  // homeserver: the message written next is held, never sent in the clear.
  // The app writes the encryption again by itself; the homeserver refuses
  // that, and the message says that a room administrator must turn it on.
  // Once the homeserver takes writes again, Finish enabling encryption turns
  // it on, and the message goes encrypted.
  {
    const name = `Sealed cut off ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    writes.set(roomId, 'lose');
    await button('More options').click();
    await button('Room Settings').click();
    await tile('Room Encryption').getByRole('button', { name: 'Enable' }).click();
    await button('Enable E2E Encryption').click();
    // The write failed without an answer.
    await tile('Room Encryption')
      .getByText(/sending the state event/)
      .waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    await tile('Room Encryption').waitFor({ state: 'hidden', ...PATIENCE });
    writes.set(roomId, 'refuse');
    await write(roomId, 'cut off words');
    await page
      .getByText('Not sent: only a room administrator can turn on encryption in this room', {
        exact: true,
      })
      .waitFor(PATIENCE);
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId && sent.body.includes('cut off words')),
      'a message went out in the clear while encryption was being turned on'
    );
    writes.delete(roomId);
    await button('Finish enabling encryption').click();
    await eventually(
      () =>
        sends.some(
          (sent) => sent.roomId === roomId && sent.type === 'm.room.encrypted' && sent.eventId
        ),
      PATIENCE
    );
    await button('Finish enabling encryption').waitFor({ state: 'hidden', ...PATIENCE });
  }

  // Held the same way, and the page is reloaded: the message still offers
  // Finish enabling encryption and Move to an encrypted room. It moves to the
  // composer of an encrypted room, and the page is reloaded again before it
  // is sent: the text is still there, never in the room it was held in, and
  // goes encrypted from the composer.
  {
    const name = `Sealed moved ${Date.now().toString(36)}`;
    await createForm(name, false);
    await button('Create').click();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    const roomId = openedRoom();
    writes.set(roomId, 'lose');
    await button('More options').click();
    await button('Room Settings').click();
    await tile('Room Encryption').getByRole('button', { name: 'Enable' }).click();
    await button('Enable E2E Encryption').click();
    await tile('Room Encryption')
      .getByText(/sending the state event/)
      .waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    await tile('Room Encryption').waitFor({ state: 'hidden', ...PATIENCE });
    writes.set(roomId, 'refuse');
    await say(page, 'moved words');
    const refusedText = page.getByText(
      'Not sent: only a room administrator can turn on encryption in this room',
      { exact: true }
    );
    await refusedText.waitFor(PATIENCE);

    await page.reload();
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await refusedText.waitFor(PATIENCE);
    await button('Finish enabling encryption').waitFor(PATIENCE);
    await button('Move to an encrypted room').click();
    await page.getByPlaceholder('Move to an encrypted room…').fill(sealed.name);
    await page.locator(`button[data-focus-index][data-room-id="${sealed.roomId}"]`).click(PATIENCE);
    await title.getByText(sealed.name, { exact: true }).waitFor(PATIENCE);
    await composer.getByText('moved words', { exact: true }).waitFor(PATIENCE);

    await page.reload();
    await title.getByText(sealed.name, { exact: true }).waitFor(PATIENCE);
    await composer.getByText('moved words', { exact: true }).waitFor(PATIENCE);
    const before = sends.length;
    written.push({ roomId: sealed.roomId, words: 'moved words', after: before });
    await composer.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await eventually(
      () =>
        sends
          .slice(before)
          .some(
            (sent) =>
              sent.roomId === sealed.roomId && sent.type === 'm.room.encrypted' && sent.eventId
          ),
      PATIENCE
    );
    // Gone from the composer, and not put back by a reload.
    await page.reload();
    await title.getByText(sealed.name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
    await new Promise((resolve) => {
      setTimeout(resolve, 2000);
    });
    assert.ok(
      !(await composer.innerText()).includes('moved words'),
      'the moved text came back after it was sent'
    );
    writes.delete(roomId);
    assert.ok(
      !sends.some((sent) => sent.roomId === roomId && sent.body.includes('moved words')),
      'a moved message went out in the room it was held in'
    );
    await page
      .locator(`[data-room-id="${roomId}"]`)
      .getByText(name, { exact: true })
      .click(PATIENCE);
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await refusedText.waitFor({ state: 'hidden', ...PATIENCE });
    await me.post(`/rooms/${encodeURIComponent(roomId)}/leave`, {});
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
    if (sent.type !== 'm.room.encrypted' || held.type !== 'm.room.encrypted') inClear.push(words);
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

const context = await browser.newContext();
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
  await browser.close();
}
