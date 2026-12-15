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

/** Closes the settings, which stay open over a change of route. */
const closeSettings = async (page) => {
  const open = page.getByText('Pre-fetch media', { exact: true }).first();
  await eventually(async () => {
    if (!(await open.isVisible())) return true;
    await page.keyboard.press('Escape');
    return false;
  }, PATIENCE);
};

const openMediaSettings = async (page) => {
  await closeSettings(page);
  await page.goto(`${base}/#/home/`);
  await page.getByTestId('account-tab').click(PATIENCE);
  await page.getByRole('button', { name: 'Media & Uploads', exact: true }).first().click(PATIENCE);
  // The section loaded, not its placeholder: until then its tile has no
  // switch, and another setting's would be found in its place.
  await page
    .getByText('Fetch the pictures and stickers other people post', { exact: false })
    .first()
    .waitFor(PATIENCE);
};

/** The readout of one pool, e.g. "Pictures and stickers". */
const poolText = async (page, name) =>
  page
    .getByText(name, { exact: true })
    .first()
    .locator('xpath=..')
    .innerText()
    .catch(() => '');

const items = async (page, name) => {
  const text = await poolText(page, name);
  const match = /(\d+) items?/.exec(text);
  return match ? Number(match[1]) : -1;
};

/** Switches a setting tile's switch named `title` to `on`. */
const setSwitch = async (page, title, on) => {
  const toggle = page
    .getByText(title, { exact: true })
    .first()
    .locator('xpath=ancestor::div[.//*[@role="switch"]][1]')
    .locator('[role="switch"]')
    .first();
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
 * The space between the rows of the card that holds the setting `title` and
 * the element `last` matches, in CSS pixels, top to bottom.
 */
const rowGaps = async (page, title, last) =>
  page
    .getByText(title, { exact: true })
    .first()
    .evaluate((start, lastRow) => {
      const end = document.evaluate(lastRow, document, null, 9, null).singleNodeValue;
      if (!end) return [];
      let card = start.parentElement;
      while (card && !card.contains(end)) card = card.parentElement;
      if (!card) return [];
      const rows = [...card.children].filter((child) => child.getBoundingClientRect().height > 0);
      return rows
        .slice(1)
        .map((row, i) =>
          Math.round(row.getBoundingClientRect().top - rows[i].getBoundingClientRect().bottom)
        );
    }, last);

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
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/#\/home\//, PATIENCE);

  await openMediaSettings(page);
  await setSwitch(page, 'Pre-fetch media', true);
  await page.getByText('Storage for pictures', { exact: true }).waitFor(PATIENCE);
  await page.getByText('Large public rooms', { exact: true }).waitFor(PATIENCE);
  assert.equal(await items(page, 'Pictures and stickers'), 0);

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
  await openMediaSettings(page);
  await eventually(async () => (await items(page, 'Pictures and stickers')) === 1, PATIENCE);
  await eventually(async () => (await items(page, 'Thumbnails')) === 1, PATIENCE);
  console.log('ok: a posted picture and its thumbnail are fetched as they arrive');
  assert.match(await poolText(page, 'Thumbnails'), / of /);

  // Off: the next one is not fetched.
  await setSwitch(page, 'Pre-fetch media', false);
  const notAhead = await post('not-ahead');
  await page.waitForTimeout(5000);
  await setSwitch(page, 'Pre-fetch media', true);
  assert.equal(await items(page, 'Pictures and stickers'), 1);

  // Click to picture: the one fetched ahead against the other, in the same
  // room and the same opening.
  await closeSettings(page);
  const shown = await timeToPictures(page, roomId, name, [ahead, notAhead]);
  console.log(
    `timing: room opened to picture shown: pre-fetched ${Math.round(shown[ahead])} ms, ` +
      `not pre-fetched ${Math.round(shown[notAhead])} ms`
  );

  // The room's own choice: Never deletes what it left.
  await closeSettings(page);
  await page.goto(`${base}/#/home/`);
  const roomRow = page.locator(`[data-room-id="${roomId}"]`).first();
  await roomRow.click({ button: 'right' });
  await page.getByRole('button', { name: 'Room Settings' }).click(PATIENCE);
  const choice = page.getByText('Pre-fetch media', { exact: true }).last();
  await choice.waitFor(PATIENCE);
  await shoot(page, 'room-default-desktop-light');
  const tile = choice.locator('xpath=ancestor::div[.//button][1]');
  await tile.getByRole('button', { name: 'Default' }).click();
  // The menu's options are buttons, in the pop-out after the tile.
  await page.getByRole('button', { name: 'Never', exact: true }).last().click();
  // Shown at once; saved when the switcher takes a choice again.
  const never = tile.getByRole('button', { name: 'Never' });
  await never.waitFor(PATIENCE);
  await eventually(async () => never.isEnabled(), PATIENCE);
  await page.keyboard.press('Escape');
  await openMediaSettings(page);
  await eventually(async () => (await items(page, 'Pictures and stickers')) === 0, PATIENCE).catch(
    async (cause) => {
      throw new Error(`still kept: ${await poolText(page, 'Pictures and stickers')}`, { cause });
    }
  );
  console.log('ok: a room set to Never loses what was fetched of it');

  // Clear empties every pool.
  await post('cleared');
  // Not from a Never room: nothing comes.
  await page.waitForTimeout(3000);
  assert.equal(await items(page, 'Pictures and stickers'), 0);
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await eventually(async () => (await items(page, 'Thumbnails')) === 0, PATIENCE);
  console.log('ok: Clear');
  if (shots) {
    // For the captures: Videos on and a network limit, so that every row of
    // those two cards shows.
    await setSwitch(page, 'Videos', true);
    await page.getByText('Storage for videos', { exact: true }).waitFor(PATIENCE);
    const limitTile = page
      .getByText('Network limit', { exact: true })
      .first()
      .locator('xpath=ancestor::div[.//button][1]');
    await limitTile.getByRole('button', { name: 'No limit' }).click(PATIENCE);
    await page.getByRole('button', { name: '5 GB', exact: true }).last().click(PATIENCE);
    await page
      .getByText(/ of 5 GB used /)
      .first()
      .waitFor(PATIENCE);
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
        await openMediaSettings(look.page);
        // eslint-disable-next-line no-await-in-loop
        await shoot(look.page, `settings-${form}-${colorScheme}`);
        // The Videos and Network limit cards with all their rows.
        for (const [title, last, shot] of [
          ['Videos', '//*[text()="Storage for videos"]', 'videos'],
          [
            'Network limit',
            '//*[text()="Network limit"]/following::*[@role="progressbar"][1]',
            'network',
          ],
        ]) {
          // eslint-disable-next-line no-await-in-loop
          await look.page.getByText(title, { exact: true }).first().scrollIntoViewIfNeeded();
          // eslint-disable-next-line no-await-in-loop
          const gaps = await rowGaps(look.page, title, last);
          console.log(`rows: ${title}, ${form} ${colorScheme}: gaps ${gaps.join(', ')} px`);
          // eslint-disable-next-line no-await-in-loop
          await shoot(look.page, `settings-${shot}-${form}-${colorScheme}`);
        }
        // eslint-disable-next-line no-await-in-loop
        await look.page
          .getByText('Pre-fetched media', { exact: true })
          .scrollIntoViewIfNeeded()
          .catch(() => undefined);
        // eslint-disable-next-line no-await-in-loop
        await shoot(look.page, `settings-usage-${form}-${colorScheme}`);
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
