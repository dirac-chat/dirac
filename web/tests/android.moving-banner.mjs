// A banner that moves, in the Android app, whose own backend loads it:
// - one moves on the card of who wears it, and the second opening is at once;
// - one that is too large shows its first frame, where the homeserver took it;
// - with less motion it stands still.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and two accounts.
// ANDROID_TEST_SCREENSHOTS names a directory for captures. With
// ANDROID_BANNER_FILE, a moving picture, it says what memory that one takes.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { device, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';
import { movingGif } from './support/movingPictures.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const pkg = process.env.ANDROID_TEST_PACKAGE ?? 'chat.dirac.dev';
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const costly = process.env.ANDROID_BANNER_FILE;
const PATIENCE = { timeout: 90_000 };
const BANNER = 'chat.commet.profile_banner';
const RED = [230, 30, 30];
const BLUE = [30, 40, 230];
const MB = 1024 * 1024;

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const room = await me.createRoom({ name: 'Banner hall', preset: 'public_chat' });
await friend.join(room);
await friend.send(room, 'look at my banner');
const wears = (mxc) =>
  friend.put(`/profile/${encodeURIComponent(friend.userId)}/${BANNER}`, { [BANNER]: mxc });
const size = { width: 1500, height: 500, colors: [RED, BLUE], ms: 400 };

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
// Asked once after sign-in otherwise, in a dialog over the page.
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const page = await (await phone.webView({ pkg })).page();
const errors = [];
page.on('pageerror', ({ message }) => {
  // The shell answers what the page asked before a reload, in one that is not there yet.
  if (!message.endsWith("(reading 'runCallback')")) errors.push(message);
});
const capture = async (name) => {
  if (shots) writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
};
/** What the app and its WebView's processes hold in memory, in MB. */
const memory = async () => {
  const listed = (await phone.shell('dumpsys meminfo')).toString();
  const [, processes] = listed.split('Total PSS by process:');
  return processes
    .split('Total PSS by OOM adjustment:')[0]
    .split('\n')
    .filter((line) => line.includes(pkg) || line.includes('webview:sandboxed'))
    .reduce((sum, line) => sum + Number(line.split('K:')[0].replaceAll(',', '')) / 1024, 0);
};

const run = async () => {
  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);
  await page.addLocatorHandler(
    page.getByText('When should pictures and videos load automatically?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
  await page.emulateMedia({ reducedMotion: 'no-preference' });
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

  const timeline = page.getByTestId('timeline');
  const card = page.getByTestId('user-profile');
  const listed = page.getByTestId('home-room-list').locator(`[data-room-id="${room}"]`);
  await listed.waitFor(PATIENCE);
  // The device's own page after a first sign-in.
  const verified = page.getByText('Device Verified', { exact: true });
  await verified
    .waitFor({ timeout: 20_000 })
    .then(() => page.getByRole('button', { name: 'Done', exact: true }).click())
    .then(() => verified.waitFor({ state: 'detached', ...PATIENCE }))
    .catch(() => undefined);
  await listed.click(PATIENCE);
  await timeline.getByText('look at my banner').waitFor(PATIENCE);

  const open = async () => {
    await timeline
      .locator(`button[data-user-id="${friend.userId}"]`)
      .filter({ has: page.locator('svg, img') })
      .first()
      .click(PATIENCE);
    await card.waitFor(PATIENCE);
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'detached', ...PATIENCE });
  };
  /** Opens the app anew, which asks for the profile again. */
  const anew = async () => {
    await page.reload();
    if (!(await timeline.isVisible().catch(() => false))) {
      await Promise.race([listed.waitFor(PATIENCE), timeline.waitFor(PATIENCE)]);
      if (!(await timeline.isVisible())) await listed.click(PATIENCE);
    }
    await timeline.getByText('look at my banner').waitFor(PATIENCE);
  };
  /**
   * Which of the two colors the screen has over some seconds. The pauses differ:
   * as long as the picture's own round, they would find the same frame each time.
   */
  const colors = async () => {
    const seen = new Set();
    for (let turn = 0; turn < 8; turn += 1) {
      // eslint-disable-next-line no-await-in-loop
      const shot = (await phone.screenshot()).toString('base64');
      // eslint-disable-next-line no-await-in-loop
      const found = await page.evaluate(
        async ({ base64, wanted }) => {
          const bytes = Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes]));
          const context = new OffscreenCanvas(1, bitmap.height).getContext('2d');
          // One column of the screen, a little in from its edge.
          context.drawImage(bitmap, -Math.round(bitmap.width * 0.7), 0);
          const { data } = context.getImageData(0, 0, 1, bitmap.height);
          return Object.keys(wanted).filter((name) => {
            let count = 0;
            for (let at = 0; at < data.length; at += 4) {
              if (wanted[name].every((part, index) => Math.abs(part - data[at + index]) < 40)) {
                count += 1;
              }
            }
            return count > 40;
          });
        },
        { base64: shot, wanted: { red: RED, blue: BLUE } }
      );
      found.forEach((name) => seen.add(name));
      // eslint-disable-next-line no-await-in-loop
      await sleep(60 + turn * 90);
    }
    return [...seen].sort();
  };
  const is = (state, patience = PATIENCE) =>
    card.locator(`[data-testid="profile-banner"][${state}]`).waitFor(patience);
  const moves = async () => {
    await is('data-moves="true"');
    assert.deepEqual(await colors(), ['blue', 'red']);
  };
  /** One of the two, whichever: a homeserver's still picture may be of another frame. */
  const standsStill = async () => {
    await is('data-drawn="true"');
    await sleep(3_000);
    await is('data-moves="false"');
    assert.equal((await colors()).length, 1);
  };

  const heavy = movingGif({ ...size, padding: 3 * MB });
  await wears(await friend.upload(heavy, 'image/gif'));
  await open();
  await moves();
  await capture('android-moving-banner');
  await close();
  await open();
  await is('data-moves="true"');
  await close();
  console.log('CASE it moves, and does so again: pass');

  const large = await friend
    .upload(movingGif({ ...size, padding: 11 * MB }), 'image/gif')
    .catch((error) => console.log(`the homeserver takes none of 11 MB: ${error.message}`));
  if (large) {
    await wears(large);
    await anew();
    await open();
    await is('data-drawn="true"');
    await sleep(3_000);
    // A homeserver may make a small moving picture of it.
    const made = await is('data-moves="true"', { timeout: 5_000 }).then(
      () => true,
      () => false
    );
    if (made) await moves();
    else await standsStill();
    await close();
    console.log(
      `CASE one that is too large ${made ? 'moves, made smaller' : 'stands still'}: pass`
    );
  }

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await wears(await friend.upload(movingGif({ ...size, padding: MB }), 'image/gif'));
  await anew();
  await open();
  await standsStill();
  await close();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  console.log('CASE with less motion it stands still: pass');

  if (costly) {
    const file = readFileSync(costly);
    const type = costly.endsWith('.gif') ? 'image/gif' : 'image/webp';
    await wears(await friend.upload(file, type));
    await anew();
    await sleep(5_000);
    const before = await memory();
    const from = Date.now();
    await open();
    await is('data-moves="true"');
    const after = Date.now() - from;
    await sleep(10_000);
    const shown = await memory();
    await close();
    await sleep(10_000);
    const closed = await memory();
    const more = (mb) => `${Math.round(mb - before)} MB more`;
    console.log(
      `a file of ${(file.length / MB).toFixed(1)} MB moves after ${after} ms: ` +
        `${Math.round(before)} MB before, ${more(shown)} while it is shown, ${more(closed)} after`
    );
  }
};

let failed = false;
try {
  await run();
  assert.deepEqual(errors, [], 'page errors');
  console.log('android moving-banner: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await capture('android-moving-banner-failure').catch(() => undefined);
} finally {
  await phone.close();
}
process.exit(failed ? 1 : 0);
