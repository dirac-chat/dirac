// Shares from other apps into the Android app with two accounts signed in,
// with the intents Android itself delivers:
// - running, a HEIC picture (`ACTION_SEND`): the share screen starts with
//   both accounts, the open one chosen, and draws the picture; the other
//   account and its room are picked, the app opens that room in that
//   account with the picture staged, and it is sent from there as a JPEG;
// - from a cold start, a PNG: picked for the first account's room, it is
//   sent from that account, by its copy, with its name;
// - a video: the share screen and its card in the composer show a picture
//   from it, not a black box, and what is sent does not say where it was
//   filmed;
// - while the app is in the background, two files chosen in the system's
//   Files app and shared from there (`ACTION_SEND_MULTIPLE`): both arrive in
//   the room and account picked;
// and nothing lands in a room that was not picked. With
// ANDROID_TEST_LARGE_SHARE, very large pictures too (see the step).
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and two accounts.
// ANDROID_TEST_SCREENSHOTS names a directory for captures.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { PLACED_FILM, tells } from './support/placedPicture.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const PATIENCE = { timeout: 90_000 };
// A picture drawn for the tests (a gradient), no camera, no metadata.
const heic = readFileSync(new URL('./fixtures/share/gradient.heic', import.meta.url));
// A test pattern, two seconds, no sound, that says where it was filmed and
// with what.
const clip = PLACED_FILM;
assert.deepEqual(tells(clip), { camera: true, place: true });
const tag = Date.now().toString(36).slice(-5);
const QUAY = `Quay ${tag}`;
const HARBOR = `Harbor ${tag}`;
const FOLDER = `/sdcard/Pictures/dirac-share-${tag}`;

const me = await device(homeserver, accounts[0]);
const other = await device(homeserver, accounts[1]);
await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, { displayname: 'Juniper' });
await other.put(`/profile/${encodeURIComponent(other.userId)}/displayname`, {
  displayname: 'Kestrel',
});
const quay = await me.createRoom({ name: QUAY, preset: 'private_chat' });
const harbor = await other.createRoom({ name: HARBOR, preset: 'private_chat' });

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const errors = [];
const attach = async () => {
  const page = await (await phone.webView({ pkg })).page();
  page.on('pageerror', (error) => errors.push(error.message));
  // Asked once per account; on a start by a share it waits behind the share
  // screen, and is answered once that is gone.
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      // The share screen may lie over it (and hide it from the accessibility
      // tree): then it is answered later. It may lie over the share screen too.
      const always = page.getByRole('button', { name: 'Always', exact: true });
      const onTop = await always
        .evaluate(
          (button) => {
            const { left, top, width, height } = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
          },
          undefined,
          { timeout: 1000 }
        )
        .catch(() => false);
      if (onTop) await always.click({ timeout: 3000 }).catch(() => undefined);
    },
    { noWaitAfter: true }
  );
  return page;
};
let page = await attach();

const shell = async (command) => (await phone.shell(command)).toString();
const capture = async (name) => {
  if (!shots) return;
  writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
};

/** A file put in the device's pictures, and its address in the media store. */
const putPicture = async (bytes, path) => {
  await phone.push(bytes, path);
  await shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${path}`);
  const name = path.split('/').pop();
  const id = await eventually(async () => {
    const found = await shell(
      `content query --uri content://media/external/file --projection _id --where "_display_name='${name}'"`
    );
    return /_id=(\d+)/.exec(found)?.[1];
  });
  return `content://media/external/file/${id}`;
};
/** Whether a JPEG's EXIF holds a location (a GPS directory); false for any other file. */
const jpegHasLocation = (bytes) => {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    const length = bytes.readUInt16BE(offset + 2);
    if (marker === 0xda) break;
    if (marker === 0xe1 && bytes.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0') {
      const tiff = offset + 10;
      const little = bytes.toString('latin1', tiff, tiff + 2) === 'II';
      const u16 = (at) => (little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at));
      const u32 = (at) => (little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
      const ifd = tiff + u32(tiff + 4);
      for (let entry = 0; entry < u16(ifd); entry += 1) {
        if (u16(ifd + 2 + entry * 12) === 0x8825) return true;
      }
    }
    offset += 2 + length;
  }
  return false;
};
const sendIntent = (uri, type) =>
  shell(
    `am start -a android.intent.action.SEND -d ${uri} -t ${type} --eu android.intent.extra.STREAM ${uri} --grant-read-uri-permission -p ${pkg}`
  );

/** What the screen shows, as the system's accessibility dump has it. */
const screen = async () => {
  await shell('uiautomator dump /sdcard/dirac-share-ui.xml');
  const xml = await shell('cat /sdcard/dirac-share-ui.xml');
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const attr = (name) => new RegExp(`${name}="([^"]*)"`).exec(node)?.[1] ?? '';
    const [x1, y1, x2, y2] = attr('bounds').match(/\d+/g).map(Number);
    return {
      text: attr('text'),
      desc: attr('content-desc'),
      id: attr('resource-id'),
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
    };
  });
};
const findOnScreen = (check) =>
  eventually(async () => (await screen()).find(check), { timeout: 30_000, every: 1000 });

const run = async () => {
  const shareRow = () => page.getByTestId('share-accounts');
  const radio = (userId) => shareRow().locator(`[data-account="${userId}"]`);
  const openAccount = () => page.evaluate(() => document.documentElement.dataset.account);
  const opened = async (account, roomId) => {
    await page.waitForFunction((id) => document.documentElement.dataset.account === id, account, {
      ...PATIENCE,
    });
    await page.waitForFunction(
      (id) => decodeURIComponent(location.href).includes(id),
      roomId,
      PATIENCE
    );
  };
  const pick = async (account, roomId) => {
    await radio(account).click();
    assert.equal(await radio(account).getAttribute('aria-checked'), 'true');
    // In the share screen: the app behind it lists rooms of its own.
    const picker = shareRow().locator('xpath=ancestor::*[.//input][1]');
    await picker.locator(`[data-room-id="${roomId}"]`).click(PATIENCE);
    await shareRow().waitFor({ state: 'detached', ...PATIENCE });
    await opened(account, roomId);
  };
  const messages = async (who, roomId) =>
    (await who.latest(roomId, 30)).filter(
      (event) => event.type === 'm.room.message' && event.sender === who.userId
    );
  const board = () => page.getByTestId('upload-board');
  const drawnCards = async (count) =>
    eventually(async () => {
      const drawn = await board()
        .getByTestId('upload-card-preview')
        .evaluateAll((all) => all.map((img) => img.complete && img.naturalWidth > 0));
      return drawn.length === count && drawn.every(Boolean) ? drawn : undefined;
    }, PATIENCE);

  // Both accounts signed in, the first one open.
  await goOnUnverified(page);
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/login/${encodeURIComponent(homeserver)}/`);
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for the homeserver') &&
      !document.querySelector('[aria-label="Looking for the homeserver…"]'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForFunction((id) => document.documentElement.dataset.account === id, me.userId, {
    ...PATIENCE,
  });
  const addAccount = page.getByTestId('add-account');
  const signInThere = async ({ user, password }) => {
    await page.evaluate((server) => {
      window.location.hash = `#/home/?addAccount=1&addAccountServer=${encodeURIComponent(server)}`;
    }, homeserver);
    await addAccount.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    await page.waitForFunction(
      () =>
        !document.body.innerText.includes('Looking for the homeserver') &&
        !document.querySelector('[aria-label="Looking for the homeserver…"]'),
      undefined,
      PATIENCE
    );
    await addAccount.locator('input[name="usernameInput"]').fill(user);
    await addAccount.locator('input[name="passwordInput"]').fill(password);
    await addAccount.getByRole('button', { name: 'Sign In', exact: true }).click();
  };
  await signInThere(accounts[1]);
  await addAccount.waitFor({ ...PATIENCE, state: 'detached' });
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    other.userId,
    PATIENCE
  );
  // Back to the first: signing in to it again switches to it.
  await signInThere(accounts[0]);
  const alreadyIn = page.getByTestId('already-signed-in-notice');
  await alreadyIn.getByRole('button', { name: 'OK' }).click(PATIENCE);
  await page.waitForFunction((id) => document.documentElement.dataset.account === id, me.userId, {
    ...PATIENCE,
  });
  await page.getByText(QUAY).first().waitFor(PATIENCE);
  console.log('signed in: two accounts, the first open');

  // Running: a HEIC, for the other account's room.
  const heicUri = await putPicture(heic, `${FOLDER}-a/gradient.heic`);
  console.log(`share intent: ${(await sendIntent(heicUri, 'image/heic')).trim()}`);
  await shareRow().waitFor(PATIENCE);
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'true');
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'false');
  assert.equal(await page.getByTestId('share-account-label').innerText(), 'Share as Juniper');
  const tile = page.getByTestId('share-preview-tile').first();
  await eventually(async () => (await tile.getAttribute('data-preview')) === 'image', PATIENCE);
  const drawn = await tile
    .locator('img')
    .evaluate((img) => img.complete && img.naturalWidth > 0 && img.naturalWidth <= 320);
  assert.ok(drawn, 'the HEIC is not drawn small');
  await capture('android-share-running');
  await pick(other.userId, harbor);
  await board().getByText('Converted HEIC').waitFor(PATIENCE);
  await drawnCards(1);
  await sleep(1500);
  await capture('android-share-placed');
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  await page.keyboard.type('shared while running');
  await page.keyboard.press('Enter');
  const warm = await eventually(async () => {
    const found = (await messages(other, harbor)).filter(
      (event) => event.content.msgtype === 'm.image'
    );
    return found.length === 1 ? found[0] : undefined;
  }, PATIENCE);
  assert.equal(warm.content.info?.mimetype, 'image/jpeg', JSON.stringify(warm.content));
  assert.equal((await messages(me, quay)).length, 0, 'something landed in the first account');
  console.log('CASE running, one HEIC, the other account picked: sent there as a JPEG: pass');

  // A cold start by a share: a PNG, for the first account's room.
  const picture = png(64, [40, 110, 170]);
  const pngName = `dirac-share-${tag}.png`;
  const pngUri = await putPicture(picture, `${FOLDER}-b/${pngName}`);
  await shell(`am force-stop ${pkg}`);
  console.log(`cold share intent: ${(await sendIntent(pngUri, 'image/png')).trim()}`);
  page = await attach();
  await shareRow().waitFor(PATIENCE);
  // The account the app opens in (the one it was left in) is chosen.
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'true');
  await capture('android-share-cold');
  await pick(me.userId, quay);
  await board().getByText(pngName).waitFor(PATIENCE);
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type('shared from a cold start');
  await page.keyboard.press('Enter');
  const cold = await eventually(async () => {
    const found = (await messages(me, quay)).filter((event) => event.content.msgtype === 'm.image');
    return found.length === 1 ? found[0] : undefined;
  }, PATIENCE);
  assert.equal(cold.content.filename ?? cold.content.body, pngName, JSON.stringify(cold.content));
  assert.equal(cold.content.info?.size, picture.length);
  assert.equal(
    (await messages(other, harbor)).filter((event) => event.content.msgtype === 'm.image').length,
    1,
    'the cold share landed in the other account too'
  );
  console.log('CASE cold start, one PNG, the first account picked: sent there as it was: pass');

  // A video: the share screen and the card it waits on both show a picture
  // from it, not the black box Android draws for a video that never played.
  const clipName = `pattern-${tag}.mp4`;
  const clipUri = await putPicture(clip, `${FOLDER}-v/${clipName}`);
  await sendIntent(clipUri, 'video/mp4');
  await shareRow().waitFor(PATIENCE);
  const clipTile = page.getByTestId('share-preview-tile').first();
  await eventually(async () => (await clipTile.getAttribute('data-preview')) === 'image', PATIENCE);
  await capture('android-share-video');
  await pick(me.userId, quay);
  await board().getByText(clipName).waitFor(PATIENCE);
  await drawnCards(1);
  const brightness = await board()
    .getByTestId('upload-card-preview')
    .evaluate((img) => {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 16, 16);
      const { data } = ctx.getImageData(0, 0, 16, 16);
      return data.reduce((sum, value, at) => (at % 4 === 3 ? sum : sum + value), 0) / (16 * 16 * 3);
    });
  assert.ok(brightness > 40, `the video's picture is black: ${brightness}`);
  await sleep(500);
  await capture('android-share-video-card');
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.press('Enter');
  const film = await eventually(async () => {
    const films = (await messages(me, quay)).filter((event) => event.content.msgtype === 'm.video');
    return films.length === 1 ? films[0] : undefined;
  }, PATIENCE);
  // The place is written over in the app's own copy: the rest is as it was.
  const [, filmServer, filmId] = /^mxc:\/\/([^/]+)\/(.+)$/.exec(film.content.url);
  const filmSent = Buffer.from(await me.downloadBytes(filmServer, filmId));
  assert.equal(tells(filmSent).place, false, 'the video went out with its place');
  assert.equal(filmSent.length, clip.length, 'the video was sent as another file');
  console.log(
    `CASE a video: a picture from it on the share screen and on its card (brightness ${Math.round(
      brightness
    )}), sent without its place: pass`
  );

  // In the background: two files shared from the Files app.
  const secondPng = png(48, [170, 80, 40]);
  await putPicture(heic, `${FOLDER}-c/c-gradient.heic`);
  await putPicture(secondPng, `${FOLDER}-c/c-square.png`);
  const folder = encodeURIComponent(`primary:${FOLDER.replace('/sdcard/', '')}-c`);
  await shell(
    `am start -a android.intent.action.VIEW -t vnd.android.document/directory -d content://com.android.externalstorage.documents/document/${folder}`
  );
  const first = await findOnScreen((node) => node.text === 'c-gradient.heic');
  const second = await findOnScreen((node) => node.text === 'c-square.png');
  // Held, the first is selected; a tap adds the second.
  await shell(`input swipe ${first.center.join(' ')} ${first.center.join(' ')} 900`);
  await findOnScreen((node) => node.text === '1 selected');
  await shell(`input tap ${second.center.join(' ')}`);
  await findOnScreen((node) => node.text === '2 selected');
  const shareAction = await findOnScreen((node) => node.desc === 'Share');
  await shell(`input tap ${shareAction.center.join(' ')}`);
  const target = await findOnScreen((node) => node.text === 'Dirac Dev');
  await capture('android-share-files-chooser');
  await shell(`input tap ${target.center.join(' ')}`);
  await shareRow().waitFor(PATIENCE);
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'true');
  await eventually(
    async () => (await page.getByTestId('share-preview-tile').count()) === 2,
    PATIENCE
  );
  // Both drawn: the HEIC decoded small, the PNG as it is.
  await eventually(
    async () =>
      (
        await page
          .getByTestId('share-preview-tile')
          .evaluateAll((all) =>
            all.map(
              (tile) =>
                tile.getAttribute('data-preview') === 'image' &&
                tile.querySelector('img')?.complete &&
                tile.querySelector('img').naturalWidth > 0
            )
          )
      ).every(Boolean),
    PATIENCE
  );
  await sleep(500);
  await capture('android-share-two-files');
  await pick(other.userId, harbor);
  await board().getByText('c-square.png').waitFor(PATIENCE);
  await board().getByText('Converted HEIC').waitFor(PATIENCE);
  await drawnCards(2);
  // Sent as the composer sends: the files and the words with them.
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.press('Enter');
  const both = await eventually(async () => {
    const found = (await messages(other, harbor)).filter(
      (event) => event.content.msgtype === 'm.image'
    );
    return found.length === 3 ? found : undefined;
  }, PATIENCE);
  const types = both
    .filter((event) => event.event_id !== warm.event_id)
    .map((event) => event.content.info?.mimetype)
    .sort();
  assert.deepEqual(types, ['image/jpeg', 'image/png']);
  assert.equal(
    (await messages(me, quay)).filter((event) => event.content.msgtype === 'm.image').length,
    1,
    'the two files landed in the first account too'
  );
  assert.equal(await openAccount(), other.userId);
  console.log('CASE in the background, two files from the Files app, the other account: pass');

  // Very large pictures (ANDROID_TEST_LARGE_SHARE: a directory on this
  // machine holding the pictures LARGE names, made beforehand: drawn, no
  // camera. Both JPEGs are 100 megapixels and carry an invented location;
  // the second, some 40 MB, is over the test servers' upload limit. The PNG
  // is 100 megapixels of noise, some 290 MB). Each is shared while the app
  // runs: the app lives on, the share screen draws it small or shows its file
  // tile, never a broken picture, and the composer sends it as it would a
  // file picked there, or says why it can't. A compression that fails is
  // said and the user chooses: the original never goes in its place
  // unasked. A still picture is never said to be prepared as animated, and
  // what goes out carries no location.
  const largeDir = process.env.ANDROID_TEST_LARGE_SHARE;
  if (!largeDir) {
    console.log('note: ANDROID_TEST_LARGE_SHARE is not set; the large shares were skipped');
    return;
  }
  const appPid = async () => (await shell(`pidof ${pkg}`)).trim();
  const running = await appPid();
  assert.ok(running, 'the app is not running');
  const LARGE = [
    ['large-gps-100mp.jpg', 'image/jpeg'],
    ['large-48mp.heic', 'image/heic'],
    // Asked about: "Not now", then "Compress to send" on its card.
    ['large-gps-over-100mp.jpg', 'image/jpeg'],
    ['large-noise-100mp.png', 'image/png'],
  ];
  const asked = page.getByText('Compress this image?', { exact: true });
  const askedFailed = page.getByTestId('compression-failed');
  // The sheet's own, not the card's.
  const compressing = asked
    .locator('xpath=ancestor::*[.//*[@data-testid="compression-preview"]][1]')
    .getByText('Compressing…', { exact: true });
  const animatedSaid = page.getByText('Preparing animated thumbnail...', { exact: true });
  for (const [name, type] of LARGE) {
    const stem = name.replace(/\.[^.]+$/, '');
    const uri = await putPicture(readFileSync(`${largeDir}/${name}`), `${FOLDER}-d/${name}`);
    const started = Date.now();
    await sendIntent(uri, type);
    await shareRow().waitFor(PATIENCE);
    const tile = page.getByTestId('share-preview-tile').first();
    const shown = await eventually(
      async () => {
        const kind = await tile.getAttribute('data-preview');
        if (kind === 'file') {
          assert.ok((await tile.innerText()).includes(name), `${name}: its tile names it`);
          return 'its file tile';
        }
        if (kind !== 'image') return undefined;
        const width = await tile
          .locator('img')
          .evaluate((img) => (img.complete ? img.naturalWidth : 0))
          .catch(() => 0);
        return width > 0 ? `a preview ${width} px wide` : undefined;
      },
      { timeout: 300_000, every: 500 }
    );
    const broken = await page.evaluate(
      () =>
        [...document.querySelectorAll('img')].filter(
          (img) => img.complete && img.naturalWidth === 0 && img.getAttribute('src')
        ).length
    );
    assert.equal(broken, 0, `${name}: a broken-image mark`);
    assert.equal(await appPid(), running, `${name}: the app started again`);
    await capture(`android-share-${stem}`);
    await pick(other.userId, harbor);
    const seen = new Set((await messages(other, harbor)).map((event) => event.event_id));
    // A picture over the asking size is asked about first: its picture there
    // is drawn small or named, never a broken one. The answer waits for the
    // compression's trial: its result, or that it can't be done, which is
    // said, with nothing offered that would do it.
    let askedShown = '';
    let askedSaid = '';
    let removed = false;
    let rescued = false;
    const answerAsked = async () => {
      if (!(await asked.isVisible())) return;
      const previewTile = page.getByTestId('compression-preview');
      askedShown = await eventually(async () => {
        const kind = await previewTile.getAttribute('data-preview');
        return kind === 'loading' ? undefined : kind;
      }, PATIENCE);
      assert.ok(['image', 'file'].includes(askedShown), `${name}: asked with ${askedShown}`);
      const settled = await eventually(
        async () => {
          if (await askedFailed.isVisible()) return 'failed';
          return (await compressing.isVisible()) ? undefined : 'compressed';
        },
        { timeout: 300_000, every: 1000 }
      );
      const failed = settled === 'failed';
      await capture(`android-share-${stem}-asked`);
      if (failed) {
        askedSaid = (await askedFailed.innerText()).replace(/\s+/g, ' ');
        assert.equal(
          await page.getByText('Compress this image only', { exact: true }).count(),
          0,
          `${name}: a compression that failed is offered`
        );
        const keep = page.getByRole('button', { name: 'Keep it as it is', exact: true });
        if (await keep.count()) {
          await keep.click();
        } else {
          await page.getByRole('button', { name: 'Remove it', exact: true }).click();
          removed = true;
        }
      } else {
        await page.getByText('Use the original this time', { exact: true }).click();
      }
      await asked.waitFor({ state: 'hidden', ...PATIENCE });
    };
    /** @type {{ content: Record<string, any> } | undefined} */
    let sentEvent;
    const outcome = await eventually(
      async () => {
        assert.ok(!(await animatedSaid.isVisible()), `${name}: said to be prepared as animated`);
        await answerAsked();
        if (removed) {
          await board().waitFor({ state: 'detached', ...PATIENCE });
          return `refused when asked, removed: "${askedSaid}"`;
        }
        sentEvent = (await messages(other, harbor)).find(
          (event) =>
            !seen.has(event.event_id) &&
            (event.content.filename ?? event.content.body ?? '').startsWith(stem)
        );
        if (sentEvent) {
          const { msgtype, info } = sentEvent.content;
          return `sent${rescued ? ' by "Compress to send"' : ''} as ${msgtype} (${
            info?.mimetype
          }, ${info?.w}x${info?.h}, ${info?.size} bytes)`;
        }
        const text = (await board().count()) ? await board().innerText() : '';
        const rescue = board().getByRole('button', { name: 'Compress to send', exact: true });
        if (!rescued && (await rescue.count())) {
          await capture(`android-share-${stem}-held`);
          rescued = true;
          await rescue.click();
          return undefined;
        }
        const refused = /This file is [^\n]*The upload limit is [^\n]*/.exec(text);
        if (refused && !(await asked.isVisible())) {
          return `held: ${refused[0].replace(/\s+/g, ' ')}`;
        }
        // The sheet can come up meanwhile, over the composer: it is answered
        // on the next round.
        const typed = await page
          .locator('[data-editable-name="RoomInput"]')
          .click({ timeout: 3000 })
          .then(() => true)
          .catch(() => false);
        if (typed) await page.keyboard.press('Enter');
        return undefined;
      },
      { timeout: 300_000, every: 3000 }
    );
    assert.equal(await appPid(), running, `${name}: the app started again`);
    await capture(`android-share-${stem}-placed`);
    if (outcome.startsWith('held')) {
      // Held for its size, the card says why, and offers no compression that
      // could not be done.
      if (askedSaid) assert.match(outcome, /This device can’t compress it/);
      await board()
        .getByRole('button', { name: /^Remove( All)?$/ })
        .click();
      await board().waitFor({ state: 'detached', ...PATIENCE });
    }
    let locationNote = '';
    if (sentEvent?.content.url) {
      const [, server, mediaId] = /^mxc:\/\/([^/]+)\/(.+)$/.exec(sentEvent.content.url);
      const bytes = await other.downloadBytes(server, mediaId);
      assert.equal(jpegHasLocation(bytes), false, `${name}: it went out with its location`);
      locationNote = ', no location in what went out';
    }
    console.log(
      `CASE large share ${name} (${type}): the share screen showed ${shown}; ${outcome}; ${Math.round(
        (Date.now() - started) / 1000
      )} s${
        askedShown
          ? `, asked with its ${askedShown} tile${askedSaid ? ` ("${askedSaid}")` : ''}`
          : ''
      }${locationNote}, the app ran on: pass`
    );
  }
};

try {
  await run();
  assert.deepEqual(errors, []);
  console.log('android share steps: ok');
} catch (error) {
  await capture('android-share-failure').catch(() => {});
  throw error;
} finally {
  await shell(
    `rm -rf ${FOLDER}-a ${FOLDER}-b ${FOLDER}-c ${FOLDER}-d ${FOLDER}-v /sdcard/dirac-share-ui.xml`
  ).catch(() => {});
  await shell('am force-stop com.android.documentsui').catch(() => {});
  await sleep(100);
  await phone.close().catch(() => {});
}
