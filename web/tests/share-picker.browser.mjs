// The share screen of the real app with two accounts signed in, against a
// real homeserver, on a phone's width and a foldable's. A development build
// takes shares from the page (`window.diracTestShare`), as the Android app
// takes them from other apps.
//
// - the screen starts with both accounts' pictures, the open one chosen;
// - previews: a HEIC (with its type, with none, with a wrong one) is
//   decoded small, a JPEG is drawn, a broken picture and an unknown file
//   show a file icon with the name; no broken-image mark anywhere;
// - choosing the other account lists its rooms and DMs, not the open
//   one's, and a search typed stays and searches the account chosen, back
//   and forth, with the accounts' pictures on the screen all the while;
// - dismissing leaves the app where it was, in the account it was in;
// - picking a room of the other account opens it there with the files and
//   the text staged in its composer, a draft that was there kept; a share
//   arriving while the first is placed waits and comes next; the HEIC's
//   upload card shows its picture, and sending sends it as a JPEG from
//   that account, with nothing in the other one;
// - at a foldable's width the dialog has the same row;
// - an account signed out elsewhere is shown so and can't be chosen.
//
// `ROOM_TEST_SCREENSHOT` names a directory for captures, light and dark.
// It needs what the `app` suite needs, and two accounts (this suite signs
// the second out of all its devices at its end).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'chromium';
const captures = process.env.ROOM_TEST_SCREENSHOT;
const PATIENCE = { timeout: 60_000 };
// A picture drawn for the tests (a gradient), no camera, no metadata.
const heicBase64 = readFileSync(
  new URL('./fixtures/share/gradient.heic', import.meta.url)
).toString('base64');
const tag = Date.now().toString(36).slice(-5);
const QUAY = `Quay ${tag}`;
const HARBOR = `Harbor ${tag}`;
// Invented names for the two throwaway accounts.
const OPEN_NAME = 'Juniper';
const OTHER_NAME = 'Kestrel';

const errors = [];

const seed = async () => {
  const me = await device(homeserver, accounts[0]);
  const other = await device(homeserver, accounts[1]);
  await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, {
    displayname: OPEN_NAME,
  });
  await other.put(`/profile/${encodeURIComponent(other.userId)}/displayname`, {
    displayname: OTHER_NAME,
  });
  const givePicture = async (who, color) =>
    who.put(`/profile/${encodeURIComponent(who.userId)}/avatar_url`, {
      avatar_url: await who.upload(png(128, color)),
    });
  await givePicture(me, [200, 90, 60]);
  await givePicture(other, [60, 120, 200]);
  const quay = await me.createRoom({ name: QUAY, preset: 'private_chat' });
  const harbor = await other.createRoom({ name: HARBOR, preset: 'private_chat' });
  const dm = await other.createRoom({
    is_direct: true,
    preset: 'trusted_private_chat',
    invite: [me.userId],
  });
  await other.setAccountData('m.direct', { [me.userId]: [dm] });
  return { me, other, quay, harbor, dm };
};

/** Files made in the page: they are what an app shares. */
const makeFiles = (page, which) =>
  page.evaluateHandle(
    async ({ heic, kinds }) => {
      const bytes = Uint8Array.from(atob(heic), (c) => c.charCodeAt(0));
      const canvasJpeg = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        const ctx = canvas.getContext('2d');
        const gradient = ctx.createLinearGradient(0, 0, 640, 480);
        gradient.addColorStop(0, '#d0603a');
        gradient.addColorStop(1, '#2a7fb8');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, 640, 480);
        return new Promise((resolve) => {
          canvas.toBlob(resolve, 'image/jpeg', 0.9);
        });
      };
      const webm = async () => {
        if (typeof MediaRecorder === 'undefined') return undefined;
        const canvas = document.createElement('canvas');
        canvas.width = 160;
        canvas.height = 120;
        const ctx = canvas.getContext('2d');
        const stream = canvas.captureStream(15);
        const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
        const parts = [];
        recorder.ondataavailable = (event) => parts.push(event.data);
        const stopped = new Promise((resolve) => {
          recorder.onstop = resolve;
        });
        recorder.start();
        let frame = 0;
        const timer = setInterval(() => {
          frame += 1;
          ctx.fillStyle = `hsl(${(frame * 20) % 360} 70% 50%)`;
          ctx.fillRect(0, 0, 160, 120);
        }, 60);
        await new Promise((resolve) => {
          setTimeout(resolve, 900);
        });
        recorder.stop();
        await stopped;
        clearInterval(timer);
        return new Blob(parts, { type: 'video/webm' });
      };
      const make = {
        heic: () => new File([bytes], 'gradient.heic', { type: 'image/heic' }),
        heicUntyped: () => new File([bytes], 'IMG_0002', { type: '' }),
        heicWrong: () => new File([bytes], 'photo.bin', { type: 'application/octet-stream' }),
        jpeg: async () => new File([await canvasJpeg()], 'canvas.jpg', { type: 'image/jpeg' }),
        broken: () =>
          new File([new TextEncoder().encode('this is not a picture')], 'broken.jpg', {
            type: 'image/jpeg',
          }),
        unknown: () => new File(['plain notes'], 'notes.txt', { type: 'text/plain' }),
        video: async () => {
          const blob = await webm();
          return blob && new File([blob], 'clip.webm', { type: 'video/webm' });
        },
      };
      const files = [];
      for (const kind of kinds) {
        const file = await make[kind]();
        if (file) files.push(file);
      }
      return files;
    },
    { heic: heicBase64, kinds: which }
  );

const share = async (page, kinds, text) => {
  const files = await makeFiles(page, kinds);
  await page.evaluate(([list, words]) => window.diracTestShare(list, words), [files, text]);
  await files.dispose();
};

const run = async (page) => {
  const { me, other, quay, harbor, dm } = await seed();
  const shot = async (name) => {
    if (!captures) return;
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.locator(`html.${scheme}-theme`).waitFor(PATIENCE);
      await sleep(250);
      await page.screenshot({ path: `${captures}/${name}-${scheme}.png` });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };
  const openAccount = () => page.evaluate(() => document.documentElement.dataset.account);
  const accountsRow = page.getByTestId('share-accounts');
  const radio = (userId) => accountsRow.locator(`[data-account="${userId}"]`);
  const label = page.getByTestId('share-account-label');
  // The share screen: the nearest box around the row that holds the search
  // too (the app behind it lists rooms of its own).
  const picker = accountsRow.locator('xpath=ancestor::*[.//input][1]');
  const list = () =>
    picker.locator('[data-room-id]').evaluateAll((all) => all.map((one) => one.textContent));
  const tiles = page.getByTestId('share-preview-tile');
  const searchInput = page.getByPlaceholder('Share to room or DM…');

  // Both accounts signed in, the first one open, on the test homeserver.
  await page.context().route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  await goOnUnverified(page);
  await page.goto(`${base}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[1].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[1].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  const username = dialog.locator('input[name="usernameInput"]');
  await username.waitFor(PATIENCE);
  await username.evaluate(
    (input, values) => {
      const userInput = /** @type {HTMLInputElement} */ (input);
      const { form } = userInput;
      const passwordInput = /** @type {HTMLInputElement} */ (
        form.elements.namedItem('passwordInput')
      );
      userInput.value = values.user;
      passwordInput.value = values.password;
      form.requestSubmit();
    },
    { user: accounts[0].user, password: accounts[0].password },
    PATIENCE
  );
  await dialog.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    me.userId,
    PATIENCE
  );
  await page.waitForFunction(() => typeof window.diracTestShare === 'function', null, PATIENCE);
  await page.waitForFunction(() => typeof window.diracSwitchAccount === 'function', null, PATIENCE);

  // A draft in the other account's room, kept through what follows.
  const switchTo = (account, destination) =>
    page.evaluate(
      ([who, where]) => window.diracSwitchAccount(who, where).then((outcome) => outcome.status),
      [account, destination]
    );
  assert.equal(await switchTo(other.userId, { kind: 'room', roomId: harbor }), 'opened');
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click(PATIENCE);
  await page.keyboard.type('half written');
  await sleep(300);
  assert.equal(await switchTo(me.userId, { kind: 'room', roomId: quay }), 'opened');
  await page.waitForFunction(
    (id) => decodeURIComponent(location.href).includes(id),
    quay,
    PATIENCE
  );
  const here = await page.evaluate(() => location.href);
  console.log('signed in: two accounts, the first open in its room');

  // Previews of every kind of file.
  await share(
    page,
    ['heic', 'heicUntyped', 'heicWrong', 'jpeg', 'broken', 'unknown', 'video'],
    'shared words'
  );
  await accountsRow.waitFor(PATIENCE);
  assert.equal(await accountsRow.getByRole('radio').count(), 2);
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'true');
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'false');
  assert.equal(await radio(other.userId).getAttribute('aria-label'), OTHER_NAME);
  await eventually(async () => (await label.innerText()) === `Share as ${OPEN_NAME}`, PATIENCE);
  const box = await radio(other.userId).boundingBox();
  // 44 CSS pixels, give or take the rounding of rem units.
  assert.ok(
    Math.round(box.width) >= 44 && Math.round(box.height) >= 44,
    `touch target ${box.width}x${box.height}`
  );
  console.log('CASE the row of accounts, the open one chosen: pass');

  await eventually(
    async () => (await page.locator('[data-preview="loading"]').count()) === 0,
    PATIENCE
  );
  const previews = await tiles.evaluateAll((elements) =>
    elements.map((element) => {
      const img = element.querySelector('img');
      return {
        name: element.getAttribute('aria-label') ?? img?.alt,
        kind: element.dataset.preview,
        width: img?.naturalWidth,
        text: element.textContent,
      };
    })
  );
  const byName = new Map(previews.map((one) => [one.name, one]));
  console.log(`previews: ${JSON.stringify(previews)}`);
  for (const name of ['gradient.heic', 'IMG_0002', 'photo.bin']) {
    const one = byName.get(name);
    assert.equal(one?.kind, 'image', `${name}: ${JSON.stringify(one)}`);
    assert.ok(one.width > 0 && one.width <= 320, `${name} decoded small: ${one.width}`);
  }
  assert.equal(byName.get('canvas.jpg')?.kind, 'image');
  assert.ok(byName.get('canvas.jpg').width > 0);
  for (const name of ['broken.jpg', 'notes.txt']) {
    const one = byName.get(name);
    assert.equal(one?.kind, 'file', `${name}: ${JSON.stringify(one)}`);
    assert.ok(one.text.includes(name), `${name} named: ${one.text}`);
  }
  const clip = byName.get('clip.webm');
  if (clip) assert.ok(['image', 'file'].includes(clip.kind), `video: ${JSON.stringify(clip)}`);
  const brokenMarks = await page.evaluate(
    () =>
      [...document.querySelectorAll('img')].filter(
        (img) => img.complete && img.naturalWidth === 0 && img.getAttribute('src')
      ).length
  );
  assert.equal(brokenMarks, 0, 'a broken-image mark is on the screen');
  console.log(
    `CASE previews: HEIC (typed, untyped, mislabeled) decoded small, JPEG drawn, broken and unknown named, video ${
      clip?.kind ?? 'not made'
    }: pass`
  );
  await shot('phone-previews');

  // Each account's own rooms, and a search that stays across a change.
  await eventually(async () => (await list()).some((name) => name.includes(QUAY)), PATIENCE);
  assert.ok(!(await list()).some((name) => name.includes(HARBOR)), 'the other account’s room');
  // Both accounts' pictures are drawn, and from here on in every frame.
  await page.waitForFunction(
    () => {
      const missing = () =>
        [...document.querySelectorAll('[data-testid="share-account"]')]
          .filter((one) => !(one.querySelector('img')?.naturalWidth > 0))
          .map((one) => one.getAttribute('aria-label'));
      if (document.querySelectorAll('[data-testid="share-account"] img').length < 2) return false;
      if (missing().length) return false;
      const watch = { on: true, frames: 0, missing: [] };
      Object.assign(window, { sharePictures: watch });
      const look = () => {
        if (!watch.on) return;
        watch.frames += 1;
        watch.missing.push(...missing());
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
      return true;
    },
    null,
    PATIENCE
  );
  await radio(other.userId).click();
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'true');
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'false');
  assert.equal(await label.innerText(), `Share as ${OTHER_NAME}`);
  await eventually(async () => (await list()).some((name) => name.includes(HARBOR)), PATIENCE);
  await eventually(
    async () => (await picker.locator(`[data-room-id="${dm}"]`).count()) === 1,
    PATIENCE
  );
  assert.ok(!(await list()).some((name) => name.includes(QUAY)), 'the open account’s room');
  await shot('phone-other-account');
  await searchInput.fill('Harb');
  await eventually(async () => (await list()).some((name) => name.includes(HARBOR)), PATIENCE);
  await radio(me.userId).click();
  await eventually(async () => (await list()).length === 0, PATIENCE);
  assert.equal(await searchInput.inputValue(), 'Harb', 'the search typed went');
  await radio(other.userId).click();
  await eventually(async () => (await list()).some((name) => name.includes(HARBOR)), PATIENCE);
  console.log(
    'CASE each account lists its own rooms and DMs, a search stays, back and forth: pass'
  );
  const pictures = await page.evaluate(() => {
    const watch = Reflect.get(window, 'sharePictures');
    watch.on = false;
    return watch;
  });
  assert.ok(pictures.frames > 10, `frames watched: ${pictures.frames}`);
  assert.deepEqual(pictures.missing, [], 'an account’s picture went while the choice changed');
  console.log(`CASE the accounts' pictures stay in all ${pictures.frames} frames: pass`);

  // Dismissed: where it was, in the account it was in.
  await page.getByRole('button', { name: 'Close' }).click();
  await accountsRow.waitFor({ state: 'detached', ...PATIENCE });
  await sleep(1000);
  assert.equal(await openAccount(), me.userId);
  assert.equal(await page.evaluate(() => location.href), here);
  console.log('CASE dismissed: same account, same room: pass');

  // Placed in the other account; a second share waits behind it.
  await share(page, ['heic', 'jpeg'], 'https://example.org/look');
  await accountsRow.waitFor(PATIENCE);
  // A new share starts with the open account chosen.
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'true');
  await radio(other.userId).click();
  await eventually(
    async () => (await picker.locator(`[data-room-id="${harbor}"]`).count()) === 1,
    PATIENCE
  );
  const second = await makeFiles(page, ['unknown']);
  await page.evaluate(
    ([room, files]) => {
      let box = document.querySelector('[data-testid="share-accounts"]');
      while (box && !box.querySelector('input')) box = box.parentElement;
      box.querySelector(`[data-room-id="${room}"]`).click();
      window.diracTestShare(files, 'second share');
    },
    [harbor, second]
  );
  await second.dispose();
  await page.waitForFunction(
    (id) => document.documentElement.dataset.account === id,
    other.userId,
    PATIENCE
  );
  await page.waitForFunction(
    (id) => decodeURIComponent(location.href).includes(id),
    harbor,
    PATIENCE
  );
  // The second share, now in the account on the screen.
  await eventually(async () => (await label.innerText()) === `Share as ${OTHER_NAME}`, PATIENCE);
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'true');
  await eventually(
    async () =>
      (
        await tiles.evaluateAll((all) =>
          all.map((one) => one.getAttribute('aria-label') ?? one.querySelector('img')?.alt)
        )
      ).join() === 'notes.txt',
    PATIENCE
  );
  await page.getByRole('button', { name: 'Close' }).click();
  await accountsRow.waitFor({ state: 'detached', ...PATIENCE });
  const board = page.getByTestId('upload-board');
  await board.getByText('canvas.jpg').waitFor(PATIENCE);
  await eventually(async () => (await board.innerText()).includes('Converted HEIC'), PATIENCE);
  assert.ok(!(await board.innerText()).includes('notes.txt'), 'the dismissed share was staged');
  const cardPictures = await eventually(async () => {
    const drawn = await board
      .getByTestId('upload-card-preview')
      .evaluateAll((all) => all.map((img) => img.complete && img.naturalWidth > 0));
    return drawn.length === 2 && drawn.every(Boolean) ? drawn : undefined;
  }, PATIENCE);
  assert.equal(cardPictures.length, 2);
  const text = await composer.innerText();
  assert.ok(
    text.includes('half written') && text.includes('https://example.org/look'),
    `composer: ${text}`
  );
  await shot('phone-placed');
  console.log(
    'CASE placed in the other account’s room, its draft kept, the next share waited: pass'
  );

  // Sent from that account, the HEIC as a JPEG.
  // Sent as the composer sends: the files and the words with them.
  await composer.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  const sent = await eventually(async () => {
    const events = (await other.latest(harbor, 20)).filter(
      (event) => event.type === 'm.room.message' && event.sender === other.userId
    );
    const images = events.filter((event) => event.content.msgtype === 'm.image');
    return images.length >= 2 && events.some((event) => event.content.msgtype === 'm.text')
      ? events
      : undefined;
  }, PATIENCE);
  const images = sent.filter((event) => event.content.msgtype === 'm.image');
  for (const event of images) {
    assert.equal(event.content.info?.mimetype, 'image/jpeg', JSON.stringify(event.content));
  }
  assert.ok(
    sent.some((event) => event.content.body?.includes('https://example.org/look')),
    'the text went'
  );
  const inQuay = (await me.latest(quay, 20)).filter((event) => event.type === 'm.room.message');
  assert.equal(inQuay.length, 0, 'something landed in the open account’s room');
  console.log('CASE sent from the account picked, the HEIC as a JPEG, nothing elsewhere: pass');

  // A foldable's width: the dialog, with the same row.
  await page.setViewportSize({ width: 884, height: 1104 });
  await sleep(500);
  await share(page, ['heic', 'unknown'], undefined);
  await accountsRow.waitFor(PATIENCE);
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'true');
  await radio(me.userId).click();
  await eventually(async () => (await list()).some((name) => name.includes(QUAY)), PATIENCE);
  await eventually(
    async () => (await page.locator('[data-preview="loading"]').count()) === 0,
    PATIENCE
  );
  await shot('foldable');
  await page.keyboard.press('Escape');
  await accountsRow.waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await openAccount(), other.userId);
  console.log('CASE a foldable’s width: the dialog has the row: pass');
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(500);

  // Signed out elsewhere: shown so, not chosen.
  assert.equal(await switchTo(me.userId, { kind: 'room', roomId: quay }), 'opened');
  await other.post('/logout/all', {});
  await share(page, ['jpeg'], undefined);
  await accountsRow.waitFor(PATIENCE);
  await eventually(
    async () => (await radio(other.userId).getAttribute('data-usable')) === 'false',
    { timeout: 120_000 }
  );
  // A tap still reaches it (aria-disabled), and says why it is not taken.
  await radio(other.userId).click({ force: true });
  assert.equal(await radio(other.userId).getAttribute('aria-checked'), 'false');
  assert.equal(await radio(me.userId).getAttribute('aria-checked'), 'true');
  assert.equal(await label.innerText(), `${OTHER_NAME} is signed out`);
  assert.match(await radio(other.userId).getAttribute('aria-label'), /signed out/);
  await eventually(async () => (await list()).some((name) => name.includes(QUAY)), PATIENCE);
  await shot('phone-signed-out');
  await page.getByRole('button', { name: 'Close' }).click();
  console.log('CASE an account signed out is shown so and can’t be chosen: pass');
};

const browser = await launchBackendBrowser(browserName);
let failed = false;
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
});
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
try {
  await run(page);
  assert.deepEqual(errors, [], 'page errors');
  console.log('share-picker: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await page.screenshot({ path: 'tmp/share-picker-failure.png' }).catch(() => undefined);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
