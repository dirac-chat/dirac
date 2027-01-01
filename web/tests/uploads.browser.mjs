// Sends files through the real app and its backend's send queue, against a
// real homeserver reached through a gate that can hold or refuse uploads:
// the timeline shows a file while it goes up, cancels it, picks it up again
// after the app was closed, and a refused file holds back what follows it
// until it is deleted. Needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';
import { teardown } from './support/teardown.mjs';
import { uploadGate } from './support/uploadGate.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const upstream = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!upstream || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

// The app reaches the homeserver through the gate; the other side talks to
// the homeserver directly.
// The client takes files over 100 MiB a different way, and the test
// homeservers take no file that large: the gate says it does.
const gate = await uploadGate(upstream, { uploadLimit: 200 * 1024 * 1024 });
const homeserver = gate.url;

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const engine = engines[browserName] ?? chromium;
const launchOptions = engines[browserName]
  ? { headless: true }
  : { headless: true, channel: browserName };

const PATIENCE = { timeout: 60_000 };
const errors = [];
const consoleLines = [];
// One profile for the whole run, so that closing the browser and starting it
// again is closing the app and starting it again.
const profile = mkdtempSync(join(tmpdir(), 'dirac-uploads-'));

/** Starts the browser on the profile, with the gate as the only homeserver. */
const start = async () => {
  const context = await engine.launchPersistentContext(profile, launchOptions);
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
  const page = context.pages()[0] ?? (await context.newPage());
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  return { context, page };
};

const run = async (first) => {
  let { context, page } = first;
  const me = await device(upstream, accounts[0]);
  const friend = await device(upstream, accounts[1]);
  const room = await me.createRoom({ name: 'Uploads', preset: 'public_chat' });
  await friend.join(room);
  await me.send(room, 'files follow');

  const sent = async (check) =>
    (await friend.latest(room, 30)).filter(
      (event) => event.sender === me.userId && event.type === 'm.room.message' && check(event)
    );
  const withBody = (body) => sent((event) => event.content?.body === body);

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  /** @type {import('playwright-core').Locator} */
  let timeline;
  /** @type {(text: string) => import('playwright-core').Locator} */
  let message;
  /** @type {import('playwright-core').Locator} */
  let composer;
  const openRoom = async () => {
    timeline = page.getByTestId('timeline');
    message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
    composer = page.locator('[data-editable-name="RoomInput"]');
    await page.locator(`[data-room-id="${room}"]`).getByText('Uploads', { exact: true }).click();
    await page.getByTestId('room-title').getByText('Uploads', { exact: true }).waitFor(PATIENCE);
    await message('files follow').waitFor(PATIENCE);
  };
  await openRoom();

  /** Attaches a picture and sends it with a caption. */
  const sendPicture = async (name, caption, color) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: png(48, color) });
    await page.getByText(name).first().waitFor(PATIENCE);
    await composer.click();
    await page.keyboard.type(caption);
    await page.keyboard.press('Enter');
  };
  const uploading = (text) => message(text).locator('[data-upload-state]');
  /** The bodies (or file names) of my messages the other side has, oldest first. */
  const order = async () =>
    (await friend.latest(room, 50))
      .filter((event) => event.sender === me.userId && event.type === 'm.room.message')
      .map((event) => event.content?.body)
      .reverse();
  const isBefore = (list, earlier, later) => {
    const a = list.indexOf(earlier);
    const b = list.indexOf(later);
    return a >= 0 && b >= 0 && a < b;
  };
  const card = (text, tab = page) => tab.locator('[data-outbox-entry]').filter({ hasText: text });
  /** Waits for a canceled message's text and its one file in the composer, and clears both. */
  const clearComposer = async (text) => {
    await composer.getByText(text).waitFor(PATIENCE);
    const board = page.getByTestId('upload-board');
    await board.getByRole('button', { name: 'Remove', exact: true }).click(PATIENCE);
    await board.waitFor({ state: 'detached', ...PATIENCE });
    // Key by key: WebKit's editor selects nothing on Control+A.
    await composer.click();
    await page.keyboard.press('End');
    for (let i = 0; i < text.length; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Backspace');
    }
    await eventually(async () => !(await composer.innerText()).includes(text));
  };
  /** Sends a text from the composer of a tab of the app. */
  const sendText = async (text, tab = page) => {
    await tab.locator('[data-editable-name="RoomInput"]').click();
    await tab.keyboard.type(text);
    await tab.keyboard.press('Enter');
  };
  /**
   * Holds the page's preparation of attachments where a step says: the
   * thumbnails of pictures (\`canvas.toBlob\`), or the handing of one named
   * file's bytes to the backend. Every file and blob handed over is listed,
   * by name, or by type and size for a thumbnail.
   */
  const barrier = async (tab = page) => {
    await tab.evaluate(() => {
      if (window.preparation) return;
      /** @type {Window['preparation']} */
      const b = {
        thumbnails: false,
        heldThumbnails: /** @type {(() => void)[]} */ ([]),
        stageFile: /** @type {string | undefined} */ (undefined),
        heldStage: /** @type {(() => void) | undefined} */ (undefined),
        staged: /** @type {string[]} */ ([]),
        release() {
          b.thumbnails = false;
          b.stageFile = undefined;
          b.heldThumbnails.splice(0).forEach((go) => go());
          b.heldStage?.();
          b.heldStage = undefined;
        },
      };
      window.preparation = b;
      const { toBlob } = HTMLCanvasElement.prototype;
      HTMLCanvasElement.prototype.toBlob = function held(callback, ...rest) {
        if (!b.thumbnails) {
          toBlob.call(this, callback, ...rest);
          return;
        }
        b.heldThumbnails.push(() => toBlob.call(this, callback, ...rest));
      };
      const { arrayBuffer } = Blob.prototype;
      Blob.prototype.arrayBuffer = function read() {
        // The transport reads a file's bytes only to hand them over.
        if (!/webTransport/.test(new Error().stack ?? '')) return arrayBuffer.call(this);
        const name = this instanceof File ? this.name : `${this.type} ${this.size}`;
        b.staged.push(name);
        if (name !== b.stageFile) return arrayBuffer.call(this);
        return new Promise((resolve) => {
          b.heldStage = () => resolve(arrayBuffer.call(this));
        });
      };
    });
    const state = () =>
      tab.evaluate(() => {
        const b = window.preparation;
        return {
          thumbnails: b.heldThumbnails.length,
          stage: !!b.heldStage,
          staged: /** @type {string[]} */ ([...b.staged]),
        };
      });
    return {
      state,
      holdThumbnails: () =>
        tab.evaluate(() => {
          window.preparation.thumbnails = true;
        }),
      holdStage: (/** @type {string} */ name) =>
        tab.evaluate((n) => {
          window.preparation.stageFile = n;
        }, name),
      release: () => tab.evaluate(() => window.preparation.release()),
    };
  };
  /** Whether a submission written down on this device mentions `text`. */
  const journalHas = (text) =>
    page.evaluate(
      (t) =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open('dirac-submissions');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const all = db
              .transaction('submissions', 'readonly')
              .objectStore('submissions')
              .getAll();
            all.onerror = () => reject(all.error);
            all.onsuccess = () => {
              db.close();
              resolve(all.result.some((record) => JSON.stringify(record).includes(t)));
            };
          };
        }),
      text
    );
  /** Attaches files and sends them with a caption. */
  const sendFiles = async (files, caption, tab = page) => {
    const chooser = tab.waitForEvent('filechooser');
    await tab.getByRole('button', { name: 'Attach' }).click();
    await (await chooser).setFiles(files);
    await tab.getByText(files.at(-1).name).first().waitFor(PATIENCE);
    await sendText(caption, tab);
  };

  // A file shows in the timeline at once, from the device, while its upload
  // is held; canceling it means the homeserver never gets the message.
  gate.mode = 'hold';
  await sendPicture('held.png', 'a held picture', [200, 40, 40]);
  await uploading('a held picture').waitFor(PATIENCE);
  await eventually(() => gate.holding === 1);
  const local = message('a held picture').locator('img').first();
  await eventually(() => local.evaluate((img) => img.complete && img.naturalWidth > 0));

  // A second tab of the app shows the same pending file.
  const secondTab = await context.newPage();
  await secondTab.goto(base);
  await secondTab
    .locator(`[data-room-id="${room}"]`)
    .getByText('Uploads', { exact: true })
    .click(PATIENCE);
  const secondLocal = secondTab
    .getByTestId('timeline')
    .locator('[data-item-id]')
    .filter({ hasText: 'a held picture' })
    .locator('img')
    .first();
  await secondLocal.waitFor(PATIENCE);
  await eventually(() => secondLocal.evaluate((img) => img.complete && img.naturalWidth > 0));
  await secondTab.close();

  // A second account on the same homeserver, in the same workers, has a
  // pending file of its own: each account's address reaches its own file.
  const harness = await context.newPage();
  await harness.goto(`${base}/tests/backend.html`);
  await harness.waitForFunction(() => window.backendHarness !== undefined);
  const call = (method, params, account) =>
    harness.evaluate(
      ([m, p, a]) => window.backendHarness.request(m, p, a),
      [method, params, account]
    );
  const read = async (handle) => harness.evaluate((h) => window.backendHarness.read(h), handle);
  const { account: pending } = await call('accounts.beginLogin', {});
  await call('auth.discover', { server: homeserver }, pending);
  const { account: carol } = await call(
    'auth.loginPassword',
    { server: homeserver, user: accounts[2].user, password: accounts[2].password },
    pending
  );
  await call('room.join', { idOrAlias: room, via: [] }, carol);
  const carolPicture = Array.from(png(40, [20, 20, 220]));
  const carolFile = await harness.evaluate(
    ([bytes, a]) => window.backendHarness.stage(bytes, 'image/png', a),
    [carolPicture, carol]
  );
  await call(
    'timeline.sendAttachment',
    {
      showHidden: false,
      roomId: room,
      focus: { t: 'live' },
      file: carolFile,
      filename: 'carol.png',
      mimeType: 'image/png',
      content: { 'm.mentions': {} },
    },
    carol
  );
  const live = { roomId: room, focus: { t: 'live' }, showHidden: false };
  const queuedUrl = async (account, body) => {
    const handle = await harness.evaluate(
      ([p, a]) => window.backendHarness.open('timeline', p, a),
      [live, account]
    );
    return eventually(async () => {
      const state = await read(handle);
      const item = state?.items?.find((i) => i.body?.content?.body === body);
      const url = item?.body?.content?.url;
      return url?.startsWith('mxc://send-queue.localhost/') ? url : undefined;
    });
  };
  const accountsHandle = await harness.evaluate(() => window.backendHarness.open('accounts', {}));
  const slotOf = async (account) =>
    eventually(
      async () => (await read(accountsHandle))?.items?.find((a) => a.account === account)?.slot
    );
  const previewOf = async (account, url) =>
    `${homeserver}/_matrix/client/v1/media/download/send-queue.localhost/${url
      .split('/')
      .pop()}?dirac_account=${await slotOf(account)}`;
  // Fetched from the client's page, which the service worker controls in
  // every browser (the harness page is not taken over).
  const fetched = (url) =>
    page.evaluate(async (u) => {
      const response = await fetch(u);
      return response.ok
        ? Array.from(new Uint8Array(await response.arrayBuffer()))
        : response.status;
    }, url);
  const carolPreview = await previewOf(carol, await queuedUrl(carol, 'carol.png'));
  assert.deepEqual(await fetched(carolPreview), carolPicture, "the second account's own file");
  const myPreview = await previewOf(me.userId, await queuedUrl(me.userId, 'a held picture'));
  const mine = await fetched(myPreview);
  assert.ok(Array.isArray(mine) && mine.length > 0, `the first account's own file: ${mine}`);
  assert.notDeepEqual(mine, carolPicture);
  await harness.evaluate((a) => window.backendHarness.removeAsUser(a), carol);
  await harness.close();

  await uploading('a held picture')
    .getByRole('button', { name: 'Cancel upload', exact: true })
    .click();
  await message('a held picture').waitFor({ state: 'detached', ...PATIENCE });
  gate.drop();
  gate.mode = 'pass';

  // An upload that the closing of the app cut off goes again at the next
  // start, by itself, and the message arrives once.
  gate.mode = 'hold';
  const seenBefore = gate.seen;
  await sendPicture('resumed.png', 'after a restart', [40, 200, 40]);
  await uploading('after a restart').waitFor(PATIENCE);
  await eventually(() => gate.seen > seenBefore);
  await context.close();
  gate.drop();
  gate.mode = 'pass';
  ({ context, page } = await start());
  await page.goto(base);
  await openRoom();
  await eventually(async () => (await withBody('after a restart')).length === 1);
  await uploading('after a restart').waitFor({ state: 'detached', ...PATIENCE });
  // The canceled one never went.
  assert.deepEqual(await withBody('a held picture'), []);

  // Several files and their text go out in the order they were sent, and a
  // text sent right after them comes after them.
  // Their preparation is held until the text is in, so the text cannot
  // overtake them by being quicker.
  {
    const preparation = await barrier();
    await preparation.holdThumbnails();
    await sendFiles(
      ['one.png', 'two.png', 'three.png'].map((name, index) => ({
        name,
        mimeType: 'image/png',
        buffer: png(32 + index, [60 * index, 120, 30]),
      })),
      'three files'
    );
    // One is prepared after the other.
    await eventually(async () => (await preparation.state()).thumbnails === 1);
    await sendText('right after the files');
    await card('right after the files')
      .getByText('Waiting for the message above')
      .waitFor(PATIENCE);
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    const early = await order();
    assert.ok(
      !['one.png', 'three files', 'right after the files'].some((body) => early.includes(body)),
      `sent while held: ${early}`
    );
    await preparation.release();
    await eventually(async () => (await withBody('right after the files')).length === 1, {
      timeout: 60_000,
    });
    const sentInOrder = await order();
    [
      ['one.png', 'two.png'],
      ['two.png', 'three.png'],
      ['three.png', 'three files'],
      ['three files', 'right after the files'],
    ].forEach(([earlier, later]) => {
      assert.ok(
        isBefore(sentInOrder, earlier, later),
        `${earlier} before ${later}: ${sentInOrder}`
      );
    });
  }

  // A message canceled while it is prepared is not handed over at all, nor
  // is a picture's thumbnail once the picture itself was canceled while
  // being handed over.
  {
    // A lossless WebP of one pixel: pictures in WebP always get a thumbnail.
    const webp = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
    const preparation = await barrier();
    await preparation.holdThumbnails();
    await sendFiles(
      [{ name: 'prepared.webp', mimeType: 'image/webp', buffer: webp }],
      'cancelled while prepared'
    );
    await eventually(async () => (await preparation.state()).thumbnails === 1);
    await card('cancelled while prepared').getByRole('button', { name: 'Cancel message' }).click();
    await card('cancelled while prepared').waitFor({ state: 'detached', ...PATIENCE });
    await clearComposer('cancelled while prepared');
    await preparation.release();

    await preparation.holdStage('staged.webp');
    await sendFiles(
      [{ name: 'staged.webp', mimeType: 'image/webp', buffer: webp }],
      'cancelled while staged'
    );
    await eventually(async () => (await preparation.state()).stage);
    await card('cancelled while staged').getByRole('button', { name: 'Cancel message' }).click();
    await card('cancelled while staged').waitFor({ state: 'detached', ...PATIENCE });
    await clearComposer('cancelled while staged');
    await preparation.release();

    // What comes next goes, and nothing of the two before it.
    await sendText('after two cancelled');
    await eventually(async () => (await withBody('after two cancelled')).length === 1, PATIENCE);
    const { staged } = await preparation.state();
    assert.ok(!staged.includes('prepared.webp'), `staged after its cancel: ${staged}`);
    assert.deepEqual(staged.slice(staged.indexOf('staged.webp')), ['staged.webp'], `${staged}`);
    const recent = await order();
    ['prepared.webp', 'staged.webp', 'cancelled while prepared', 'cancelled while staged'].forEach(
      (body) => assert.ok(!recent.includes(body), `${body} was sent: ${recent}`)
    );
  }

  // Two tabs of the account keep a room's order between them: a text sent
  // from one tab waits behind a file the other tab still prepares, while a
  // text to another room goes at once. A tab that is closed holds nothing
  // back: what it left goes from the tab that waits, and then the text.
  {
    const elsewhere = await me.createRoom({ name: 'Elsewhere', preset: 'public_chat' });
    await friend.join(elsewhere);
    const bodiesIn = async (roomId) =>
      (await friend.latest(roomId, 20))
        .filter((event) => event.sender === me.userId && event.type === 'm.room.message')
        .map((event) => event.content?.body);
    /** Opens the app in another tab, on a room. */
    const openTab = async () => {
      const tab = await context.newPage();
      await tab.goto(base);
      return tab;
    };
    const showRoom = async (tab, roomId, name) => {
      await tab
        .locator(`[data-room-id="${roomId}"]`)
        .getByText(name, { exact: true })
        .click(PATIENCE);
      await tab.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
    };

    const preparation = await barrier();
    await preparation.holdThumbnails();
    await sendFiles(
      [{ name: 'first.png', mimeType: 'image/png', buffer: png(36, [10, 200, 200]) }],
      'from the first tab'
    );
    await eventually(async () => (await preparation.state()).thumbnails === 1);
    await eventually(() => journalHas('first.png'));

    const second = await openTab();
    await showRoom(second, room, 'Uploads');
    await sendText('from the second tab', second);
    await card('from the second tab', second)
      .getByText('Waiting for a message sent in another tab')
      .waitFor(PATIENCE);
    await showRoom(second, elsewhere, 'Elsewhere');
    await sendText('to another room', second);
    await eventually(async () => (await bodiesIn(elsewhere)).includes('to another room'));
    assert.deepEqual(await withBody('from the second tab'), [], 'the text overtook the file');
    await preparation.release();
    await eventually(async () => (await withBody('from the second tab')).length === 1, PATIENCE);
    const twoTabs = await order();
    assert.ok(
      isBefore(twoTabs, 'from the first tab', 'from the second tab'),
      JSON.stringify(twoTabs)
    );

    // Now the second tab holds a file, and is closed while this tab's text
    // waits behind it.
    const held = await barrier(second);
    await showRoom(second, room, 'Uploads');
    await held.holdThumbnails();
    await sendFiles(
      [{ name: 'left.png', mimeType: 'image/png', buffer: png(37, [200, 10, 200]) }],
      'left by a closed tab',
      second
    );
    await eventually(async () => (await held.state()).thumbnails === 1);
    await eventually(() => journalHas('left.png'));
    await sendText('after a closed tab');
    await card('after a closed tab')
      .getByText('Waiting for a message sent in another tab')
      .waitFor(PATIENCE);
    await second.close();
    await eventually(async () => (await withBody('after a closed tab')).length === 1, PATIENCE);
    const afterClose = await order();
    assert.ok(
      isBefore(afterClose, 'left by a closed tab', 'after a closed tab'),
      JSON.stringify(afterClose)
    );
  }

  {
    // A file larger than the browser keeps until it is uploaded is uploaded
    // straight away, on the card, which can cancel it before anything
    // reaches the room. (Chromium keeps no single value over about 126 MiB;
    // the client goes direct above 100 MiB in every browser.) The test
    // homeservers take no file this large: the gate answers in their place.
    // Random bytes, and from a file, as Playwright hands over no buffer over
    // 50 MB.
    const bigFiles = mkdtempSync(join(tmpdir(), 'dirac-big-'));
    const bigFile = (name, size = 101 * 1024 * 1024) => {
      const path = join(bigFiles, name);
      writeFileSync(path, randomBytes(size));
      return path;
    };
    const sendBig = async (names, caption, size = undefined) => {
      const list = [names].flat();
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Attach' }).click();
      await (await chooser).setFiles(list.map((name) => bigFile(name, size)));
      await page.getByText(list.at(-1)).first().waitFor(PATIENCE);
      await composer.click();
      await page.keyboard.type(caption);
      await page.keyboard.press('Enter');
    };
    try {
      gate.mode = 'hold';
      const abortedBefore = gate.aborted;
      await sendBig('away.bin', 'kept away');
      await card('kept away').locator('[data-outbox-state="uploading"]').waitFor(PATIENCE);
      await card('kept away')
        .getByText('Too large to keep on this device', { exact: false })
        .waitFor(PATIENCE);
      await eventually(() => gate.holding === 1);
      await card('kept away').getByRole('button', { name: 'Cancel message' }).click();
      await card('kept away').waitFor({ state: 'detached', ...PATIENCE });
      // The browser itself abandoned the upload. It closes the connection
      // once what it had already sent is read (Chromium keeps it open while
      // nothing is), so the gate reads on: the upload ends well short.
      gate.drain();
      await eventually(() => gate.aborted === abortedBefore + 1);
      const abandoned = gate.uploads.at(-1);
      assert.ok(
        abandoned.abandoned && abandoned.received < abandoned.length,
        JSON.stringify(abandoned)
      );
      // The text came back to the composer.
      await clearComposer('kept away');

      // A text sent while such an upload is under way waits for it, and
      // follows it once it is up.
      const standInsBefore = gate.standIns;
      await sendBig('later.bin', 'kept away again');
      await card('kept away again').locator('[data-outbox-state="uploading"]').waitFor(PATIENCE);
      await eventually(() => gate.holding === 1);
      await composer.click();
      await page.keyboard.type('after the big file');
      await page.keyboard.press('Enter');
      await card('after the big file').getByText('Waiting for the message above').waitFor(PATIENCE);
      gate.release('stand-in');
      await eventually(async () => (await withBody('after the big file')).length === 1, {
        timeout: 120_000,
      });
      assert.equal(gate.standIns, standInsBefore + 1);
      const sentOrder = await order();
      assert.ok(
        isBefore(sentOrder, 'kept away again', 'after the big file'),
        JSON.stringify(sentOrder)
      );
      assert.deepEqual(await withBody('kept away'), []);

      // An upload that fails on the way (here the homeserver answers 502) is
      // tried again by itself, without the user's Retry.
      const seenBeforeFailure = gate.seen;
      const standInsBeforeRetry = gate.standIns;
      gate.mode = 502;
      await sendBig('flaky.bin', 'up on the second try');
      await eventually(() => gate.seen > seenBeforeFailure);
      // Meanwhile the card says that it waits, and until when.
      await card('up on the second try')
        .getByText(/^Upload interrupted, trying again at \d/)
        .waitFor(PATIENCE);
      gate.mode = 'stand-in';
      await eventually(async () => (await withBody('up on the second try')).length === 1, {
        timeout: 120_000,
      });
      assert.equal(gate.standIns, standInsBeforeRetry + 1);

      // A direct upload the homeserver refuses as too large is not tried
      // again, and its card says why.
      gate.mode = 413;
      const seenBeforeRefusal = gate.seen;
      await sendBig('refused.bin', 'too big straight away');
      const refusedCard = card('too big straight away');
      await refusedCard.getByText('Failed — too large for your homeserver').waitFor(PATIENCE);
      assert.equal(gate.seen, seenBeforeRefusal + 1, 'a refused file was tried again');
      await refusedCard.getByRole('button', { name: 'Remove' }).click();
      await refusedCard.waitFor({ state: 'detached', ...PATIENCE });
      gate.mode = 'pass';

      // A session the homeserver refuses while large files go up (slowly,
      // here) stops the upload; once the session comes back by itself, the
      // files go up again and the message is sent, with nothing to do. These
      // two are more than the device keeps (the journal's limit): only the
      // tab holds them, also while it shows that the session ended.
      await clearComposer('too big straight away');
      gate.mode = 'slow';
      const seenBeforeEnd = gate.seen;
      const standInsBeforeEnd = gate.standIns;
      await sendBig(
        ['through-refusal-1.bin', 'through-refusal-2.bin'],
        'sent once the session is back',
        129 * 1024 * 1024
      );
      await eventually(() => gate.seen === seenBeforeEnd + 1);
      gate.refuseTokens = true;
      const ended = page.getByTestId('session-ended');
      await ended.waitFor(PATIENCE);
      gate.mode = 'stand-in';
      gate.refuseTokens = false;
      await ended.waitFor({ state: 'detached', timeout: 120_000 });
      await eventually(async () => (await withBody('sent once the session is back')).length === 1, {
        timeout: 180_000,
      });
      const throughRefusal = await order();
      assert.ok(
        isBefore(throughRefusal, 'through-refusal-1.bin', 'through-refusal-2.bin') &&
          isBefore(throughRefusal, 'through-refusal-2.bin', 'sent once the session is back'),
        JSON.stringify(throughRefusal)
      );
      assert.equal(gate.standIns, standInsBeforeEnd + 2);
      gate.mode = 'pass';

      // A file larger than the homeserver says it takes is not uploaded, and
      // the answer says it is too large, which the card shows as such. (The
      // composer keeps such a file from being sent when it knows the limit:
      // this is for when it did not, so the backend is asked directly.)
      const seenBeforeHuge = gate.seen;
      const overLimit = await context.newPage();
      await overLimit.goto(`${base}/tests/backend.html`);
      await overLimit.waitForFunction(() => window.backendHarness !== undefined);
      const refused = await overLimit.evaluate(
        async ([roomId, account]) => {
          const backend = window.backendHarness;
          const type = 'application/octet-stream';
          const file = await backend.stageSize(201 * 1024 * 1024, type, account);
          try {
            await backend.request(
              'timeline.sendAttachment',
              {
                showHidden: false,
                roomId,
                focus: { t: 'live' },
                file,
                filename: 'huge.bin',
                mimeType: type,
                content: {},
                direct: 'over-limit',
              },
              account
            );
            return 'sent';
          } catch (error) {
            return { code: error.code, matrix: error.matrix, message: error.message };
          }
        },
        [room, me.userId]
      );
      await overLimit.close();
      assert.equal(refused?.matrix?.errcode, 'M_TOO_LARGE', JSON.stringify(refused));
      assert.equal(refused?.matrix?.status, 413, JSON.stringify(refused));
      assert.equal(gate.seen, seenBeforeHuge, 'a file over the limit was uploaded');

      // A takeover of the journal (on coming back to the tab) never brings a
      // canceled submission back. The app once read the records, asked which
      // tabs are open, and wrote what it read: here the question is held, the
      // file canceled meanwhile, and then the question answered.
      gate.mode = 'hold';
      await sendBig('revived.bin', 'not to come back');
      await card('not to come back').locator('[data-outbox-state="uploading"]').waitFor(PATIENCE);
      await eventually(() => journalHas('revived.bin'));
      await eventually(() => gate.holding === 1);
      await page.evaluate(() => {
        const { locks } = navigator;
        const query = locks.query.bind(locks);
        window.takeoverAsked = new Promise((asked) => {
          locks.query = () =>
            new Promise((answer) => {
              asked();
              window.answerTakeover = () => {
                locks.query = query;
                answer(query());
              };
            });
        });
      });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await page.evaluate(() => window.takeoverAsked);
      await card('not to come back').getByRole('button', { name: 'Cancel message' }).click();
      await card('not to come back').waitFor({ state: 'detached', ...PATIENCE });
      gate.drain();
      await clearComposer('not to come back');
      await eventually(async () => !(await journalHas('revived.bin')));
      await page.evaluate(() => window.answerTakeover());
      await new Promise((resolve) => {
        setTimeout(resolve, 2000);
      });
      assert.equal(await journalHas('revived.bin'), false, 'the cancelled file came back');
      // Nor does the next start send anything of it.
      await context.close();
      gate.mode = 'stand-in';
      ({ context, page } = await start());
      await page.goto(base);
      await openRoom();
      await new Promise((resolve) => {
        setTimeout(resolve, 10_000);
      });
      assert.equal(await journalHas('revived.bin'), false, 'the cancelled file is kept');
      assert.deepEqual(await withBody('not to come back'), []);

      // What the app had not handed over when it closed goes first at the
      // next start: a message sent before the app has taken that up waits
      // for it. Here another page of the app's origin holds the lock the
      // takeover waits for. Of two files, the first was handed over before
      // the app closed: the journal trimmed the record, and the takeover
      // takes it, and the second file must still be read after the restart
      // (WebKit could not, when the file was in the record rewritten).
      gate.mode = 'hold';
      await sendBig(['handed-over.bin', 'recovered.bin'], 'from before the restart');
      await card('from before the restart')
        .locator('[data-outbox-state="uploading"]')
        .waitFor(PATIENCE);
      await eventually(() => journalHas('recovered.bin'));
      await eventually(() => gate.holding === 1);
      const standInsBeforeFirst = gate.standIns;
      gate.release('stand-in');
      gate.mode = 'hold';
      await eventually(() => gate.standIns === standInsBeforeFirst + 1);
      await eventually(() => gate.holding === 1, { timeout: 120_000 });
      await eventually(() => journalHas('"issued":1'));
      await context.close();
      gate.drain();
      gate.mode = 'stand-in';
      ({ context, page } = await start());
      const takeLock = `dirac-outbox-take ${me.userId}`;
      const holder = await context.newPage();
      await holder.goto(`${base}/tests/backend.html`);
      await holder.evaluate(
        (name) =>
          new Promise((held) => {
            navigator.locks.request(
              name,
              () =>
                new Promise((release) => {
                  window.releaseTake = release;
                  held();
                })
            );
          }),
        takeLock
      );
      await page.goto(base);
      await openRoom();
      // The app waits for the lock.
      await eventually(() =>
        holder.evaluate(
          async (name) =>
            ((await navigator.locks.query()).pending ?? []).some((lock) => lock.name === name),
          takeLock
        )
      );
      await composer.click();
      await page.keyboard.type('typed before the recovery');
      await page.keyboard.press('Enter');
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
      assert.deepEqual(
        await withBody('typed before the recovery'),
        [],
        'a message overtook what the app took up at the start'
      );
      await holder.evaluate(() => window.releaseTake());
      await holder.close();
      await eventually(async () => (await withBody('typed before the recovery')).length === 1, {
        timeout: 120_000,
      });
      const recoveredOrder = await order();
      assert.ok(
        isBefore(recoveredOrder, 'handed-over.bin', 'recovered.bin') &&
          isBefore(recoveredOrder, 'recovered.bin', 'from before the restart') &&
          isBefore(recoveredOrder, 'from before the restart', 'typed before the recovery'),
        JSON.stringify(recoveredOrder)
      );
      // Each file went up once.
      assert.equal(gate.standIns, standInsBeforeFirst + 2);
    } finally {
      gate.mode = 'pass';
      rmSync(bigFiles, { recursive: true, force: true });
    }
  }

  // A file the homeserver refuses fails, and the text after it waits behind
  // it; deleting the file lets the text go.
  gate.mode = 413;
  await sendPicture('refused.png', 'too big to send', [40, 40, 200]);
  const refused = message('too big to send');
  // It says why.
  await refused.getByText(/^Failed to send: too large for your homeserver/).waitFor(PATIENCE);
  gate.mode = 'pass';
  await composer.click();
  await page.keyboard.type('behind the file');
  await page.keyboard.press('Enter');
  await message('behind the file').waitFor(PATIENCE);
  await new Promise((resolve) => {
    setTimeout(resolve, 3000);
  });
  assert.deepEqual(await withBody('behind the file'), [], 'the text overtook the failed file');
  await pressSettled(refused.getByRole('button', { name: 'Delete' }));
  await refused.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await withBody('behind the file')).length === 1);
  assert.deepEqual(await withBody('too big to send'), []);

  return { context, page };
};

let session;
try {
  session = await start();
  const { page } = session;
  try {
    session = await run(session);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      browser: browserName,
      shownWhileUploading: true,
      cancelled: true,
      resumedAfterRestart: true,
      wedgeClearedByDelete: true,
      secondTabPreview: true,
      secondAccountPreview: true,
      filesThenTextInOrder: true,
      directUploadCancelAndOrder: true,
      directUploadThroughRefusal: true,
      twoTabsInOrder: true,
      recoveredBeforeNewSends: true,
      uploadsSeen: gate.seen,
    })
  );
} finally {
  const down = teardown();
  await down.step('closing the browser', () => session?.context.close().catch(() => undefined));
  await down.step('closing the gate', () => gate.close());
  rmSync(profile, { recursive: true, force: true });
}
