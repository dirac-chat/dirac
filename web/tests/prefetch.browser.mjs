// The media pre-fetch, on a Dirac server with a store key: its settings in
// Settings → Media & Uploads and in a room's settings, the usage readout and
// Clear, and how much sooner a picture shows when it was fetched ahead. The
// suite starts the server itself (DIRAC_SERVER_BIN, DIRAC_SERVER_WEB, as the
// `server` suite does). With PREFETCH_SHOTS set to a folder it leaves
// captures there: light and dark, desktop and phone width.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { diracServer, signInToServer } from './support/diracServer.mjs';
import { device, eventually } from './support/homeserver.mjs';
import {
  closeSettings,
  openPage,
  openSettings,
  settingRow,
  settingsOf,
} from './support/openSettings.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const binary = process.env.DIRAC_SERVER_BIN;
if (!homeserver || accounts.length < 2 || !binary) {
  console.log(
    'skipped: DIRAC_SERVER_BIN, DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set'
  );
  process.exit(0);
}
const web = resolve(process.env.DIRAC_SERVER_WEB ?? 'dist');
const port = Number(process.env.SERVER_TEST_PORT ?? 8098);
const shots = process.env.PREFETCH_SHOTS;
const PATIENCE = { timeout: 60_000 };

/** A PNG of noise, `width` × `height`: about three bytes a pixel, as a photo. */
const noisyPng = (width, height) => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8 + body.length);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc(body), 4 + body.length);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = [];
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from([0]), randomBytes(width * 3));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

const server = await diracServer({ binary, web, port, storeKey: true });
const { base } = server;
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'msedge');
const errors = [];

/** A context of the given look, signed in to the server. */
const signedIn = async (look = {}) => {
  const context = await browser.newContext({ deviceScaleFactor: 1, ...look });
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
  await signInToServer(page, base);
  return { context, page };
};

const PICTURES = 'Pictures and stickers';
const SMALL = 'Thumbnails';

/** Closes the settings, if they are open. */
const leaveSettings = async (page) => {
  if ((await settingsOf(page).count()) > 0) await closeSettings(page, PATIENCE);
};

const openStorage = async (page) => {
  await leaveSettings(page);
  await page.goto(`${base}/#/home/`);
  await openSettings(page, 'Storage', PATIENCE);
  await settingRow(page, 'prefetch').getByRole('switch').waitFor(PATIENCE);
};

/** What a kind of what Dirac keeps takes, as the page says it; nothing for none. */
const sizeOf = async (page, name) => {
  const part = settingRow(page, 'used').locator('[data-part]').filter({ hasText: name });
  // In one look: it can go at any moment.
  const [shown] = await part.allInnerTexts();
  return shown?.replace(name, '').trim();
};

/** Switches the setting `id` to `on`. */
const setSwitch = async (page, id, on) => {
  const toggle = settingRow(page, id).getByRole('switch');
  // The switch is disabled until the settings have loaded, and while one
  // change is saved: clicked again only once it can take a click and a
  // previous click has had time to show.
  let clicked = 0;
  await eventually(async () => {
    if (((await toggle.getAttribute('aria-checked')) === 'true') === on) return true;
    if (Date.now() - clicked > 3000 && (await toggle.isEnabled())) {
      await toggle.click();
      clicked = Date.now();
    }
    return false;
  }, PATIENCE);
};

const shoot = async (page, name) => {
  if (!shots) return;
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(shots, `${name}.png`) });
};

/**
 * Opens `roomId` from the home list and returns, for each event of
 * `eventIds`, the milliseconds from the click until its picture showed.
 */
const timeToPictures = async (page, roomId, name, eventIds) => {
  await page.goto(`${base}/#/home/`);
  const row = page.locator(`[data-room-id="${roomId}"]`).getByText(name, { exact: true });
  await row.waitFor(PATIENCE);
  await page.evaluate((ids) => {
    const started = performance.now();
    const shown = {};
    const scope = /** @type {any} */ (window);
    scope.__picturesShown = shown;
    const look = () => {
      for (const id of ids) {
        if (shown[id] === undefined) {
          const img = document.querySelector(`[data-message-id="${id}"] img`);
          if (img && img.complete && img.naturalWidth > 0) shown[id] = performance.now() - started;
        }
      }
      if (ids.some((id) => shown[id] === undefined)) requestAnimationFrame(look);
    };
    // Started at the click, which follows at once.
    scope.__lookForPictures = () => requestAnimationFrame(look);
  }, eventIds);
  await page.evaluate(() => /** @type {any} */ (window).__lookForPictures());
  await row.click();
  await eventually(
    async () =>
      page.evaluate(
        (ids) => ids.every((id) => /** @type {any} */ (window).__picturesShown[id] !== undefined),
        eventIds
      ),
    PATIENCE
  );
  return page.evaluate(() => /** @type {any} */ (window).__picturesShown);
};

const run = async () => {
  await server.start();
  if (shots) await mkdir(shots, { recursive: true });
  const { context, page } = await signedIn({ viewport: { width: 1280, height: 800 } });

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);

  await openStorage(page);
  await setSwitch(page, 'prefetch', true);
  await settingRow(page, 'prefetchSpace').waitFor(PATIENCE);
  await settingRow(page, 'prefetchPublic').waitFor(PATIENCE);
  assert.equal(await sizeOf(page, PICTURES), undefined);

  // A friend posts a picture while the room is not open.
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const name = `Pre-fetch ${Date.now().toString(36)}`;
  const roomId = await me.createRoom({ name, invite: [friend.userId] });
  await friend.join(roomId);
  await page
    .locator(`[data-room-id="${roomId}"]`)
    .first()
    .waitFor({ state: 'attached', ...PATIENCE })
    .catch(() => undefined);
  const post = async (seed) => {
    const picture = noisyPng(1200, 900);
    const url = await friend.upload(picture);
    return friend.sendEvent(roomId, 'm.room.message', {
      msgtype: 'm.image',
      body: `picture-${seed}.png`,
      url,
      info: { mimetype: 'image/png', w: 1200, h: 900, size: picture.length },
    });
  };
  const ahead = await post('ahead');
  await openStorage(page);
  await eventually(() => sizeOf(page, PICTURES), PATIENCE);
  await eventually(() => sizeOf(page, SMALL), PATIENCE);
  const one = await sizeOf(page, PICTURES);
  console.log('ok: a posted picture and its thumbnail are fetched as they arrive');

  // Off: the next one is not fetched.
  await setSwitch(page, 'prefetch', false);
  const notAhead = await post('not-ahead');
  await page.waitForTimeout(5000);
  await setSwitch(page, 'prefetch', true);
  assert.equal(await sizeOf(page, PICTURES), one);

  // Click to picture: the one fetched ahead against the other, in the same
  // room and the same opening.
  await leaveSettings(page);
  const shown = await timeToPictures(page, roomId, name, [ahead, notAhead]);
  console.log(
    `timing: room opened to picture shown: pre-fetched ${Math.round(shown[ahead])} ms, ` +
      `not pre-fetched ${Math.round(shown[notAhead])} ms`
  );

  // The room's own choice: Never deletes what it left.
  const chooseForRoom = async (choice) => {
    await leaveSettings(page);
    await page.goto(`${base}/#/home/`);
    const roomRow = page.locator(`[data-room-id="${roomId}"]`).first();
    await roomRow.click({ button: 'right' });
    await page.getByRole('button', { name: 'Room Settings' }).click(PATIENCE);
    await openPage(page, 'Media & Search', PATIENCE);
    const choices = settingsOf(page).getByRole('radiogroup', {
      name: 'Fetch pictures as they arrive',
    });
    await choices.waitFor(PATIENCE);
    await shoot(page, 'room-default-desktop-light');
    const radio = choices.getByRole('radio', { name: choice, exact: true });
    await radio.click(PATIENCE);
    await eventually(async () => (await radio.getAttribute('aria-checked')) === 'true', PATIENCE);
  };
  await chooseForRoom('Never');
  await settingsOf(page)
    .getByText('Dirac removes media downloaded in advance for this room from this device.')
    .waitFor(PATIENCE);
  await openStorage(page);
  await eventually(async () => (await sizeOf(page, PICTURES)) === undefined, PATIENCE).catch(
    async (cause) => {
      throw new Error(`still kept: ${await sizeOf(page, PICTURES)}`, { cause });
    }
  );
  console.log('ok: a room set to Never loses what was fetched of it');

  // Nothing comes from a room set to Never.
  await post('cleared');
  await page.waitForTimeout(3000);
  assert.equal(await sizeOf(page, PICTURES), undefined);
  // Fetched again, and deleted at a press, whatever its size.
  await chooseForRoom('Always');
  await post('kept');
  await openStorage(page);
  await eventually(() => sizeOf(page, PICTURES), PATIENCE);
  await settingsOf(page)
    .getByRole('button', { name: 'Delete the pictures kept here' })
    .click(PATIENCE);
  await eventually(
    async () =>
      (await sizeOf(page, PICTURES)) === undefined && (await sizeOf(page, SMALL)) === undefined,
    PATIENCE
  );
  console.log('ok: deleted at a press');
  if (shots) {
    // For the captures: videos on, so that every row shows.
    await setSwitch(page, 'prefetchVideos', true);
    await page.getByRole('button', { name: /^Storage for videos: / }).waitFor(PATIENCE);
  }
  await context.close();

  // Captures: light and dark, desktop and phone width.
  if (shots) {
    const looks = [
      ['desktop', { width: 1280, height: 900 }],
      ['phone', { width: 390, height: 844 }],
    ];
    for (const [form, viewport] of looks) {
      for (const colorScheme of ['light', 'dark']) {
        // eslint-disable-next-line no-await-in-loop
        const look = await signedIn({
          viewport,
          colorScheme,
          deviceScaleFactor: 2,
          isMobile: form === 'phone',
          hasTouch: form === 'phone',
        });
        // eslint-disable-next-line no-await-in-loop
        await openStorage(look.page);
        // eslint-disable-next-line no-await-in-loop
        await shoot(look.page, `settings-${form}-${colorScheme}`);
        // eslint-disable-next-line no-await-in-loop
        await look.context.close();
      }
    }
  }
  assert.deepEqual(errors, []);
};

try {
  await run();
  console.log('prefetch suite: PASS');
} catch (error) {
  console.error('prefetch suite: FAIL', error);
  console.error(server.tail());
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.remove();
}
