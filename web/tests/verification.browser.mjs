// Drives the verification of one device by another in the real app against
// a real homeserver, with a browser per device of one account: a new device
// asks, a verified one accepts, both show the same emoji and both say so.
// The new device then reads the encrypted history. A third device is turned
// down, then verified from the settings of the second. In Chromium, a fourth
// device scans the QR code of the first with a camera that films the code;
// its answer to the code is refused once and sent again.
// It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright-core';
import { holdRequests, matrixProxy } from './support/matrixProxy.mjs';
import {
  continueForNow,
  device,
  eventually,
  keepLinkPreviewsOff,
  png,
  say,
  signInPrompt,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { closeDevices, keysState, openDevices } from './support/messageKeys.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 1) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const launch = (options = {}) =>
  engines[browserName]
    ? engines[browserName].launch({ headless: true, ...options })
    : chromium.launch({ channel: browserName, headless: true, ...options });
const browser = await launch();

// What the fake camera films, as a Y4M video of one frame: what is written
// there before the camera opens is what it sees.
const filmDir = mkdtempSync(join(tmpdir(), 'dirac-qr-'));
const film = join(filmDir, 'camera.y4m');
const FILM_WIDTH = 640;
const FILM_HEIGHT = 480;
/** Films dark squares at `dark` (module coordinates of a `side` square). */
const shoot = (side, dark) => {
  const scale = Math.floor(Math.min(FILM_WIDTH, FILM_HEIGHT) / (side + 4));
  const left = Math.floor((FILM_WIDTH - side * scale) / 2);
  const top = Math.floor((FILM_HEIGHT - side * scale) / 2);
  const luma = Buffer.alloc(FILM_WIDTH * FILM_HEIGHT, 235);
  dark.forEach(([x, y]) => {
    for (let row = 0; row < scale; row += 1) {
      const start = (top + y * scale + row) * FILM_WIDTH + left + x * scale;
      luma.fill(16, start, start + scale);
    }
  });
  const chroma = Buffer.alloc((FILM_WIDTH / 2) * (FILM_HEIGHT / 2), 128);
  writeFileSync(
    film,
    Buffer.concat([
      Buffer.from(`YUV4MPEG2 W${FILM_WIDTH} H${FILM_HEIGHT} F10:1 Ip A1:1 C420jpeg\nFRAME\n`),
      luma,
      chroma,
      chroma,
    ])
  );
};
shoot(1, []);
// Only Chromium can film a file.
const camera =
  browserName === 'firefox' || browserName === 'webkit'
    ? undefined
    : await launch({
        args: [
          '--use-fake-device-for-media-stream',
          '--use-fake-ui-for-media-stream',
          `--use-file-for-fake-video-capture=${film}`,
        ],
      });

let secrets;
let encryptedHeld = 0;
const releaseSecrets = () => {
  secrets?.release();
  secrets = undefined;
};
const verificationProxy = await matrixProxy(homeserver, async (method, url) => {
  if (secrets && method === 'PUT' && url.pathname.includes('/sendToDevice/m.room.encrypted/')) {
    encryptedHeld += 1;
    await secrets.pending;
  }
  return undefined;
});
const PATIENCE = { timeout: 60_000 };
const SECRET = 'the tide table is in the blue folder';

const errors = [];
const consoleLines = [];
const pages = [];

/**
 * A browser of its own: to the homeserver, another device of the account.
 * With `seen`, the backend runs in a dedicated worker, whose requests the
 * suite's routes see; a shared worker's they do not.
 */
const newDevice = async (from = browser, { seen = false } = {}) => {
  const context = await from.newContext();
  if (from === camera) await context.grantPermissions(['camera'], { origin: base });
  if (seen) {
    await context.addInitScript(() => {
      delete window.SharedWorker;
    });
  }
  // Every device uses the gate. A device verified earlier in the suite
  // could also answer a later request for secrets.
  const server = verificationProxy.url;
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

const dialogOf = (page) => page.getByTestId('verification-dialog');
const inPhase = (page, phase) =>
  page.locator(`[data-testid="verification-dialog"][data-phase="${phase}"]`);

/** On a phone the step is a page over the whole window, not a dialog. */
const assertFullPage = async (page) => {
  await eventually(async () => {
    const { width, height } = page.viewportSize();
    const box = await dialogOf(page).boundingBox();
    return box && box.x === 0 && box.y === 0 && box.width === width && box.height === height;
  }, PATIENCE);
};

/**
 * Waits for the emoji of a verification that was accepted. Where both
 * devices could scan a code (headless WebKit reports a camera on every page),
 * the dialog first asks how to verify, and the page picks emoji.
 */
const toEmoji = async (page) => {
  const compare = inPhase(page, 'compare');
  const choice = inPhase(page, 'ready').getByTestId('verification-emoji');
  await compare.or(choice).first().waitFor(PATIENCE);
  if (await choice.isVisible()) await choice.click();
  await compare.waitFor(PATIENCE);
};

/**
 * Asks from a new device until a verified one shows the request: from the
 * prompt its sign-in opens, or, `fromSidebar`, from the sidebar after the
 * prompt was left. A device that has only just logged in can ask before the
 * others have heard of it, and such a request is dropped: the user asks
 * again, and so does this.
 */
const ask = async (from, to, { fromSidebar = false } = {}) => {
  if (fromSidebar) {
    await from.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
    const control = from.getByTestId('recovery-tab');
    assert.equal(await control.count(), 1);
    const openAccount = from.locator('[data-testid="account-group"][data-active="true"]');
    const tile = openAccount.locator('[data-testid="home-tab"] + [data-variant="tile"]');
    await tile.click();
  }
  const dialog = fromSidebar ? from.getByTestId('recovery-dialog') : signInPrompt(from);
  await dialog.getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
  await inPhase(from, 'requested').getByText('Waiting for your other device').waitFor(PATIENCE);
  let asked = 1;
  await eventually(async () => {
    const arrived = await inPhase(to, 'requested')
      .waitFor({ timeout: 8_000 })
      .then(
        () => true,
        () => false
      );
    if (arrived) return true;
    asked += 1;
    await dialogOf(from).getByRole('button', { name: 'Ask Again' }).click();
    return false;
  }, PATIENCE);
  return asked;
};

/**
 * While the key of the backup is on its way, Devices says so and the rail
 * shows nothing. `checkStall`: once it has not come for two minutes, the
 * rail asks for the Recovery Key.
 */
const checkWaitingForKeys = async (page, heldBefore, checkStall = false) => {
  await page.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => encryptedHeld > heldBefore, PATIENCE);
  await openDevices(page, PATIENCE);
  assert.equal(await keysState(page), 'waiting');
  await closeDevices(page, PATIENCE);
  assert.equal(await page.getByTestId('recovery-tab').count(), 0);
  if (checkStall) {
    await page
      .locator('[data-testid="recovery-tab"][data-keys="stalled"]')
      .click({ timeout: 180_000 });
    const status = page.getByTestId('message-keys-dialog');
    await status.getByText('has not arrived', { exact: false }).waitFor(PATIENCE);
    await status.getByRole('button', { name: 'Enter Recovery Key', exact: true }).waitFor(PATIENCE);
    await status.getByRole('button', { name: 'Done', exact: true }).click();
  }
  releaseSecrets();
};

let asked = 0;
let qr = false;
let scannerLetGo = '';

const run = async () => {
  const outside = await device(homeserver, accounts[0]);
  const vault = await outside.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const gallery = await outside.createRoom({ name: 'Gallery', preset: 'private_chat' });
  const greeting = await outside.send(gallery, 'Pictures from the pier');
  const picture = await outside.upload(png(16, [40, 100, 160]));
  for (const body of ['pier.png', 'dock.png']) {
    // eslint-disable-next-line no-await-in-loop
    await outside.sendEvent(gallery, 'm.room.message', {
      msgtype: 'm.image',
      body,
      url: picture,
      info: { w: 16, h: 16, mimetype: 'image/png' },
    });
  }
  // The pictures are not the newest: a room may open with its newest event
  // alone, and a picture shown on its own joins no group that loads above it.
  await outside.send(gallery, 'That was the pier');
  const openVault = async (page) => {
    await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
    await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
    await waitForLinkPreviewsOff(page, PATIENCE);
  };

  // The first device gives the account its identity and its recovery, and
  // writes in an encrypted room.
  const first = await newDevice();
  await first.locator('[data-testid="recovery-tab"][data-need="setup"]').waitFor(PATIENCE);
  await first.getByTestId('recovery-tab').click();
  const setup = first.getByTestId('recovery-dialog');
  await setup.getByRole('button', { name: 'Continue' }).click();
  // The dialog goes on once the key is saved or copied.
  await setup.getByRole('button', { name: 'Download', exact: true }).click();
  await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  await setup.waitFor({ state: 'detached', ...PATIENCE });
  await openVault(first);
  await say(first, SECRET);
  await first.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
  await eventually(async () => {
    const version = await outside.get('/room_keys/version').catch(() => undefined);
    return version && version.count > 0;
  }, PATIENCE);

  // From here on the first device is verified, whatever other devices the
  // account gets: what is noted if it ever says otherwise.
  const needsOfFirst = () =>
    first.evaluate(() => {
      const page = /** @type {any} */ (window);
      page.__needs ??= [];
      const needs = page.__needs;
      const look = () => {
        for (const mark of document.querySelectorAll('[data-testid="recovery-tab"]')) {
          if (!needs.includes(mark.dataset.need)) needs.push(mark.dataset.need);
        }
      };
      if (!page.__needsWatched) {
        page.__needsWatched = true;
        new MutationObserver(look).observe(document, {
          subtree: true,
          childList: true,
          attributeFilter: ['data-need'],
        });
      }
      look();
      return needs;
    });
  await first.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
  assert.deepEqual(await needsOfFirst(), []);

  // A second device cannot read the message. Instead of the recovery key it
  // asks the first device.
  const second = await newDevice();
  await continueForNow(second, PATIENCE);
  await openVault(second);
  const timeline = second.getByTestId('timeline');
  await timeline.getByText('Verify this device', { exact: false }).waitFor(PATIENCE);
  assert.equal(await timeline.getByText(SECRET).count(), 0);
  asked = await ask(second, first, { fromSidebar: true });

  // The first device says who asks, and accepts. Both show the same seven
  // emoji.
  await dialogOf(first).getByText('asks to be verified').waitFor(PATIENCE);
  // Beside the account: a new sign-in to verify, and nothing about this one.
  await first.getByTestId('sign-in-request').waitFor({ state: 'attached', ...PATIENCE });
  assert.equal(await first.getByTestId('unverified-devices-tab').count(), 0);
  await dialogOf(first).getByRole('button', { name: 'Accept' }).click();
  await toEmoji(first);
  await inPhase(second, 'compare').waitFor(PATIENCE);
  const shown = (page) => page.getByTestId('verification-emojis').innerText();
  const emojis = await shown(first);
  assert.equal(await shown(second), emojis);
  assert.equal(await first.getByTestId('verification-emojis').locator('> *').count(), 7);

  // One says that they match and waits for the other; then both are done.
  await dialogOf(second).getByRole('button', { name: 'They Match' }).click();
  await inPhase(second, 'confirmed').getByText('Waiting for your other device').waitFor(PATIENCE);
  secrets = holdRequests();
  await dialogOf(first).getByRole('button', { name: 'They Match' }).click();
  await inPhase(first, 'done').getByText('is verified').waitFor(PATIENCE);
  await inPhase(second, 'done').getByText('This device is verified').waitFor(PATIENCE);
  await dialogOf(first).getByRole('button', { name: 'Done' }).click();
  await dialogOf(second).getByRole('button', { name: 'Done' }).click();
  await dialogOf(first).waitFor({ state: 'detached', ...PATIENCE });
  await dialogOf(second).waitFor({ state: 'detached', ...PATIENCE });

  assert.deepEqual(await needsOfFirst(), [], 'the first device stayed verified throughout');
  await first.getByTestId('sign-in-request').waitFor({ state: 'detached', ...PATIENCE });

  await checkWaitingForKeys(second, 0, true);

  // The second device takes the account's secrets and reads the message
  // where it stands.
  await second.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
  await timeline.getByText(SECRET).waitFor(PATIENCE);

  // Watch from document start so a tile removed before Home loads still fails.
  await second.addInitScript(() => {
    const selector = '[data-testid="recovery-tab"][data-variant="tile"]';
    const observer = new MutationObserver((records) => {
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) {
            document.documentElement.dataset.verificationTileFlashed = 'true';
          }
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await second.reload();
  await openVault(second);
  await timeline.getByText(SECRET).waitFor(PATIENCE);
  assert.equal(await second.getByTestId('recovery-tab').count(), 0);
  assert.equal(
    await second.evaluate(() => document.documentElement.dataset.verificationTileFlashed),
    undefined
  );

  // A freshly verified sign-in learns its first reaction once the homeserver
  // has it. Both menus show it on the next opening, in this same session.
  await second.locator(`[data-room-id="${gallery}"]`).getByText('Gallery', { exact: true }).click();
  const message = timeline.locator(`[data-message-id="${greeting}"]`);
  const openMessageMenu = async () => {
    await message.hover();
    await message.getByRole('button', { name: 'Message options' }).click();
  };
  const octopus = second.getByRole('button', { name: 'octopus', exact: true });
  const addReaction = second.getByText('Add Reaction', { exact: true });
  await openMessageMenu();
  await addReaction.waitFor(PATIENCE);
  assert.equal(await octopus.count(), 0);
  await addReaction.click();
  await second.getByPlaceholder('Search or Text Reaction').fill('octopus');
  await second.locator('[data-emoji-data="🐙"]').first().click(PATIENCE);
  await eventually(async () =>
    (
      await outside.latest(gallery)
    ).some(
      (event) =>
        event.type === 'm.reaction' &&
        event.sender === outside.userId &&
        event.content['m.relates_to']?.event_id === greeting &&
        event.content['m.relates_to']?.key === '🐙'
    )
  );
  await openMessageMenu();
  await octopus.waitFor(PATIENCE);
  await second.keyboard.press('Escape');
  await octopus.waitFor({ state: 'hidden', ...PATIENCE });
  await timeline
    .getByTestId('image-group')
    .locator('[data-image-tile]')
    .filter({ has: second.getByRole('img', { name: 'dock.png', exact: true }) })
    .getByRole('button', { name: 'Image options' })
    .click();
  await octopus.waitFor(PATIENCE);
  await second.keyboard.press('Escape');
  await openVault(second);

  // Its settings agree: this device and the first are vouched for.
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Devices', exact: true }).click();
  await second
    .getByTestId('current-device')
    .getByText('Verified', { exact: true })
    .waitFor(PATIENCE);
  await second
    .getByTestId('other-devices')
    .locator(`[data-device-id]:not([data-device-id="${outside.deviceId}"])`)
    .getByText('Verified', { exact: true })
    .waitFor(PATIENCE);
  await second.keyboard.press('Escape');

  // A third device asks too, and is turned down: it says so, and stays
  // unverified.
  // The account has a phone too, which push reaches: asking wakes it, through
  // the push gateway.
  const gateway = 'https://push.dirac.chat/_matrix/push/v1/notify';
  const phone = { app_id: 'chat.dirac', pushkey: 'a-phone-push-token' };
  await outside.post('/pushers/set', {
    ...phone,
    kind: 'http',
    app_display_name: 'Dirac',
    device_display_name: 'PHONE',
    lang: 'en',
    append: true,
    data: { url: gateway, format: 'event_id_only', tag: 'a-random-tag' },
  });
  const third = await newDevice(browser, { seen: true });
  const wakes = [];
  // What the gateway learns of the page that asks: no cookie or referrer, and
  // in Chromium alone, which always names it, the site.
  const askers = [];
  await third.context().route(gateway, async (route) => {
    const { origin = 'null', referer, cookie } = await route.request().allHeaders();
    askers.push({ origin, referer, cookie });
    wakes.push(JSON.parse(route.request().postData()));
    await route.fulfill({ json: { rejected: [] } });
  });
  const desktopViewport = second.viewportSize();
  await second.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await second.waitForURL(/#\/home\/$/, PATIENCE);
  await second.setViewportSize({ width: 320, height: 720 });
  // The second is closed while the third asks. Opened again, in a window the
  // user does not look at, it has the request, and tells of it.
  await second.addInitScript(() => {
    const page = /** @type {any} */ (window);
    page.__told = [];
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        Object.assign(this, { title, body: options?.body });
        page.__told.push(this);
      }

      close() {
        /** @type {any} */ (this).closed = true;
      }
    }
    page.Notification = RecordedNotification;
    document.hasFocus = () => false;
  });
  const reopenAt = second.url();
  await second.goto('about:blank');
  await signInPrompt(third).getByRole('button', { name: 'Use Another Device' }).click(PATIENCE);
  await inPhase(third, 'requested').getByText('Waiting for your other device').waitFor(PATIENCE);
  await eventually(async () => wakes.length > 0, PATIENCE);
  assert.deepEqual(wakes, [
    {
      notification: {
        wake: 'verification',
        devices: [{ ...phone, data: { tag: 'a-random-tag' } }],
      },
    },
  ]);
  const site =
    browserName === 'firefox' || browserName === 'webkit' ? 'null' : new URL(base).origin;
  assert.deepEqual(askers, [{ origin: site, referer: undefined, cookie: undefined }]);
  await second.goto(reopenAt);
  await inPhase(second, 'requested').getByText('asks to be verified').waitFor(PATIENCE);
  await assertFullPage(second);
  const told = () =>
    second.evaluate(() =>
      /** @type {any} */ (window).__told
        .filter(({ title }) => title === 'New sign-in to verify')
        .map(({ body, closed }) => ({ body, closed: closed === true }))
    );
  await eventually(async () => (await told()).length > 0, PATIENCE);
  const [{ body: toldBody, closed: toldClosed }, ...toldAgain] = await told();
  assert.match(toldBody, /signed in to your account\. If it is you, verify it\.$/);
  assert.equal(toldClosed, false);
  assert.equal(toldAgain.length, 0, 'one notification tells of the request');
  // A press on it brings the request back over what is open.
  await dialogOf(second).getByRole('button', { name: 'Close', exact: true }).click();
  await dialogOf(second).waitFor({ state: 'detached', ...PATIENCE });
  await second.evaluate(() => {
    const { __told: shown } = /** @type {any} */ (window);
    shown.find(({ title }) => title === 'New sign-in to verify').onclick();
  });
  await inPhase(second, 'requested').waitFor(PATIENCE);
  await dialogOf(second).getByRole('button', { name: 'Decline' }).click();
  await dialogOf(second).waitFor({ state: 'detached', ...PATIENCE });
  // Answered on another device: the phone is woken to take its notification
  // down, in its own time.
  await eventually(async () => wakes.length > 1, PATIENCE);
  assert.deepEqual(wakes[1], { notification: { ...wakes[0].notification, prio: 'low' } });
  await outside.post('/pushers/set', { ...phone, kind: null });
  await inPhase(third, 'cancelled').getByText('was canceled').waitFor(PATIENCE);
  await dialogOf(third).getByText('Close', { exact: true }).click();
  await dialogOf(third).waitFor({ state: 'detached', ...PATIENCE });
  await third.locator('[data-testid="recovery-tab"][data-need="verify"]').waitFor(PATIENCE);
  await eventually(async () => (await told()).every(({ closed }) => closed), PATIENCE);
  await second.getByTestId('account-tab').click();
  await second.getByRole('button', { name: 'Devices', exact: true }).click();

  // The second device then verifies the third from its settings, which ask
  // that device alone. The third closes the dialog while it is asked: that
  // hides it, the request goes on, and "Verification in Progress" brings the
  // dialog back.
  const verifyThird = second
    .getByTestId('other-devices')
    .locator(`[data-device-id]:not([data-device-id="${outside.deviceId}"])`)
    .getByTestId('verify-device');
  await verifyThird.waitFor(PATIENCE);
  assert.equal(await verifyThird.count(), 1);
  const deviceId = await verifyThird.evaluate(
    (button) => button.closest('[data-device-id]').dataset.deviceId
  );
  const row = second.locator(`[data-device-id="${deviceId}"]`);
  await row.getByRole('button', { name: 'Rename', exact: true }).click();
  const deviceName = 'Dirac Web (Brave on Windows) · silver-heron';
  await row.locator('input[name="nameInput"]').fill(deviceName);
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  const name = row.getByTestId('device-name');
  await name.filter({ hasText: deviceName }).waitFor(PATIENCE);
  const activity = row.getByText('Last activity:', { exact: true }).locator('..');
  const assertRowFits = async () => {
    assert.ok((await name.boundingBox()).width > 100, 'device name has room to wrap in words');
    if (await activity.count()) {
      assert.ok(
        (await activity.boundingBox()).width > 100,
        'last activity has room to wrap in words'
      );
    }
    const { height } = await row.boundingBox();
    assert.ok(height < 300, `device row fits within 300 px (got ${height})`);
    const chips = row.getByRole('button').or(row.getByText('Unverified', { exact: true }));
    for (const chip of await chips.all()) {
      const { x, width } = await chip.boundingBox();
      assert.ok(x >= 0 && x + width <= 321, 'device action fits inside the viewport');
    }
  };
  await assertRowFits();
  await second.evaluate(() => {
    document.documentElement.style.fontSize = '130%';
  });
  await assertRowFits();
  const captures = process.env.ROOM_TEST_SCREENSHOT;
  if (captures) {
    mkdirSync(captures, { recursive: true });
    await second.emulateMedia({ colorScheme: 'dark' });
    await row.scrollIntoViewIfNeeded();
    await second.screenshot({ path: join(captures, 'devices-after-320-130-dark.png') });
  }
  await second.evaluate(() => {
    document.documentElement.style.fontSize = '';
  });
  if (captures) {
    await second.setViewportSize({ width: 360, height: 720 });
    await row.scrollIntoViewIfNeeded();
    await second.screenshot({ path: join(captures, 'devices-after-360-dark.png') });
  }
  // Both are phones from here: the one that verifies and the one verified.
  await third.setViewportSize({ width: 360, height: 720 });
  await verifyThird.click();
  await inPhase(third, 'requested').getByText('asks to verify this device').waitFor(PATIENCE);
  await inPhase(second, 'requested')
    .getByText('Accept the request on your other device')
    .waitFor(PATIENCE);
  if (captures) await second.screenshot({ path: join(captures, 'verification-over-settings.png') });
  await assertFullPage(second);
  await assertFullPage(third);
  await dialogOf(third).getByRole('button', { name: 'Close', exact: true }).click();
  await dialogOf(third).waitFor({ state: 'detached', ...PATIENCE });
  await third.getByTestId('verification-reopen').click();
  await dialogOf(third).getByRole('button', { name: 'Accept' }).click();
  await toEmoji(third);
  await inPhase(second, 'compare').waitFor(PATIENCE);
  assert.equal(
    await third.getByTestId('verification-emojis').innerText(),
    await second.getByTestId('verification-emojis').innerText()
  );
  await assertFullPage(third);
  await dialogOf(third).getByRole('button', { name: 'They Match' }).click();
  await dialogOf(second).getByRole('button', { name: 'They Match' }).click();
  await inPhase(second, 'done').getByText('is verified').waitFor(PATIENCE);
  await inPhase(third, 'done').getByText('This device is verified').waitFor(PATIENCE);
  await dialogOf(second).getByRole('button', { name: 'Done' }).click();
  await dialogOf(third).getByRole('button', { name: 'Done' }).click();
  await third.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
  await second.keyboard.press('Escape');
  await second.setViewportSize(desktopViewport);

  if (camera) {
    // A fourth device, with a camera, asks. The first, without one, shows a
    // code; the fourth offers to scan it, and scans it.
    const fourth = await newDevice(camera, { seen: true });
    await ask(fourth, first);
    await dialogOf(first).getByRole('button', { name: 'Accept' }).click();
    const code = inPhase(first, 'ready').getByTestId('verification-qr-code');
    await code.waitFor(PATIENCE);
    assert.equal(await dialogOf(first).getByTestId('verification-scan').count(), 0);
    const [side, path] = await code.evaluate((svg) => [
      svg.viewBox.baseVal.width,
      svg.querySelector('path').getAttribute('d'),
    ]);
    const dark = [...path.matchAll(/M(\d+) (\d+)h1v1h-1z/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    assert.ok(dark.length > 100, path);
    shoot(side, dark);
    // The fourth's answer to the code is refused the first time: the code
    // stays taken, the fourth says that the first was not reached, and Try
    // Again sends the same answer, with the same transaction ID, which the
    // first takes once.
    const answers = [];
    await fourth.context().route(
      (url) => url.pathname.includes('/sendToDevice/m.key.verification.start/'),
      async (route) => {
        answers.push(new URL(route.request().url()).pathname.split('/').pop());
        if (answers.length === 1) {
          await route.fulfill({
            status: 403,
            json: { errcode: 'M_FORBIDDEN', error: 'refused by the test' },
          });
        } else await route.continue();
      }
    );
    await inPhase(fourth, 'ready').getByTestId('verification-scan').click();
    const unreached = inPhase(fourth, 'confirmed').getByTestId('verification-answer-failure');
    await unreached.getByText('Could not reach the other device').waitFor(PATIENCE);
    assert.equal(await dialogOf(first).getByText('show that the scan worked?').count(), 0);
    await dialogOf(fourth).getByTestId('verification-answer-again').click();
    await unreached.waitFor({ state: 'detached', ...PATIENCE });

    // The fourth knows the code is right and waits; the first is asked
    // whether the fourth shows that, and says so. Both are done.
    await inPhase(fourth, 'confirmed').getByText('The scan worked.').waitFor(PATIENCE);
    await inPhase(first, 'compare').getByText('show that the scan worked?').waitFor(PATIENCE);
    const heldBefore = encryptedHeld;
    secrets = holdRequests();
    await dialogOf(first).getByRole('button', { name: 'Yes' }).click();
    await inPhase(first, 'done').getByText('is verified').waitFor(PATIENCE);
    await inPhase(fourth, 'done').getByText('This device is verified').waitFor(PATIENCE);
    assert.equal(answers.length, 2, `${answers}`);
    assert.equal(answers[0], answers[1], 'the answer went again as it was');
    await dialogOf(fourth).getByRole('button', { name: 'Done' }).click();
    await checkWaitingForKeys(fourth, heldBefore);
    await fourth.getByTestId('recovery-tab').waitFor({ state: 'detached', ...PATIENCE });
    await openVault(fourth);
    await fourth.getByTestId('timeline').getByText(SECRET).waitFor(PATIENCE);
    qr = true;

    // The scanner lets go of the camera however it ends, and asks for it
    // afresh each time it opens: after a close, after a refusal, and when it
    // was closed while the camera was still opening, with the page alive
    // throughout. A fifth device, with a camera too, asks the fourth: each
    // can scan the other's code, so the fifth can close its scanner and show
    // its own code.
    const fifth = await newDevice(camera);
    await ask(fifth, fourth);
    await dialogOf(fourth).getByRole('button', { name: 'Accept' }).click();
    const scan = inPhase(fifth, 'ready').getByTestId('verification-scan');
    await scan.waitFor(PATIENCE);
    // Each camera frame's requests, as the scanner makes them: passed on,
    // refused, or held back once the camera gave its stream.
    await fifth.evaluate(() => {
      const page = /** @type {any} */ (window);
      Object.assign(page, { __camera: 'pass', __asked: 0, __streams: [], __holding: [] });
      new MutationObserver((records) => {
        records.forEach((record) =>
          record.addedNodes.forEach((node) => {
            if (!(node instanceof HTMLIFrameElement) || node.getAttribute('allow') !== 'camera') {
              return;
            }
            const devices = node.contentWindow?.navigator.mediaDevices;
            if (!devices) return;
            const open = devices.getUserMedia.bind(devices);
            devices.getUserMedia = async (constraints) => {
              page.__asked += 1;
              if (page.__camera === 'fail') {
                throw new DOMException('refused by the test', 'NotAllowedError');
              }
              const stream = await open(constraints);
              page.__streams.push(stream);
              if (page.__camera === 'hold') {
                await new Promise((resolve) => {
                  page.__holding.push(resolve);
                });
              }
              return stream;
            };
          })
        );
      }).observe(document.body, { childList: true });
    });
    const cameraNow = () =>
      fifth.evaluate(() => {
        const page = /** @type {any} */ (window);
        return {
          asked: page.__asked,
          live: page.__streams.map((stream) =>
            stream.getTracks().some((track) => track.readyState === 'live')
          ),
          frames: document.querySelectorAll('iframe[allow="camera"]').length,
          holding: page.__holding.length,
        };
      });
    const cameraMode = (mode) =>
      fifth.evaluate((next) => {
        /** @type {any} */ (window).__camera = next;
      }, mode);
    const closeScanner = () =>
      dialogOf(fifth).getByRole('button', { name: 'Show My Code Instead' }).click();
    const letGo = (asked) =>
      eventually(async () => {
        const now = await cameraNow();
        return now.asked === asked && now.frames === 0 && now.live.every((live) => !live);
      }, PATIENCE);
    const opened = (asked) =>
      eventually(async () => {
        const now = await cameraNow();
        return now.asked === asked && now.live[now.live.length - 1] === true;
      }, PATIENCE);
    await scan.click();
    await opened(1);
    await closeScanner();
    await letGo(1);
    await scan.click();
    await opened(2);
    await closeScanner();
    await letGo(2);
    await cameraMode('fail');
    await scan.click();
    await dialogOf(fifth).getByText('may not use the camera').waitFor(PATIENCE);
    await letGo(3);
    await cameraMode('pass');
    await closeScanner();
    await scan.click();
    await opened(4);
    await closeScanner();
    await letGo(4);
    await cameraMode('hold');
    await scan.click();
    await eventually(async () => (await cameraNow()).holding === 1, PATIENCE);
    await closeScanner();
    await fifth.evaluate(() =>
      /** @type {any} */ (window).__holding.splice(0).forEach((resolve) => resolve())
    );
    await letGo(5);
    await cameraMode('pass');
    await scan.waitFor(PATIENCE);
    await dialogOf(fifth).getByRole('button', { name: 'Cancel', exact: true }).click();
    await inPhase(fifth, 'cancelled').getByText('was canceled').waitFor(PATIENCE);
    await letGo(5);
    await dialogOf(fifth).getByText('Close', { exact: true }).click();
    await dialogOf(fifth).waitFor({ state: 'detached', ...PATIENCE });
    await inPhase(fourth, 'cancelled').getByText('was canceled').waitFor(PATIENCE);
    await dialogOf(fourth).getByText('Close', { exact: true }).click();
    scannerLetGo = 'after a close, a refusal and a close while opening';
  }

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the pages showed when a step failed says more than the failure.
    const texts = await Promise.all(
      pages.map((page) => page.evaluate(() => document.body.innerText).catch(() => ''))
    );
    pages.forEach((page, index) => {
      console.error(['URL', page.url()].join(': '));
      console.error(['PAGE', texts[index].slice(0, 1200)].join(': '));
    });
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      verify: true,
      history: true,
      decline: true,
      qr,
      scanner: scannerLetGo,
      asked,
    })
  );
} finally {
  releaseSecrets();
  verificationProxy.close();
  await browser.close();
  await camera?.close();
}
