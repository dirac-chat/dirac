// A message swiped to the left is answered in the Android app, with the
// touches Android itself makes (`input`), so the WebView's own scrolling and
// the system's back gesture are in the run too:
// - a swipe to the left answers the message, one held past the threshold is
//   felt as one vibration and shows the icon, a short one does nothing;
// - scrolling with a drift to the left scrolls, a code block scrolls
//   sideways, and two taps still answer;
// - the system's back gesture from the right edge goes back and answers
//   nothing, and so does a swipe to the right.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and two accounts.
// ANDROID_TEST_SCREENSHOTS names a directory for captures and a recording.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { androidDevices } from './support/androidDevice.mjs';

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
const THEIRS = 'The ferry leaves at nine';
const MINE = 'ten minutes early';

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
await me.put(`/profile/${encodeURIComponent(me.userId)}/displayname`, { displayname: 'Robin' });
await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
  displayname: 'Casey',
});
const room = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
await friend.join(room);
for (let index = 1; index <= 25; index += 1) {
  await friend.send(room, `Tide table, page ${index}`);
}
const wide = `const route = [${Array.from({ length: 30 }, (_, i) => `"buoy ${i}"`).join(', ')}];`;
await friend.sendEvent(room, 'm.room.message', {
  msgtype: 'm.text',
  body: wide,
  format: 'org.matrix.custom.html',
  formatted_body: `<pre><code class="language-js">${wide}</code></pre>`,
});
await friend.send(room, 'The ferry leaves at nine, meet at the pier?');
await me.send(room, 'I will be there ten minutes early');

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
// Asked once after sign-in otherwise, in a dialog over the page.
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const page = await (await phone.webView({ pkg })).page();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

const shell = async (command) => (await phone.shell(command)).toString();
const capture = async (name) => {
  if (!shots) return;
  writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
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

  const listed = page.getByTestId('home-room-list').locator(`[data-room-id="${room}"]`);
  const timeline = page.getByTestId('timeline');
  // The first: a later one may quote it.
  const rowOf = (text) => timeline.locator('[data-item-id]', { hasText: text }).first();
  const icon = page.getByTestId('swipe-reply');
  const replyBar = page.getByRole('button', { name: 'Cancel reply' });
  const contentX = async () => (await page.getByTestId('client-content').boundingBox())?.x;
  await listed.waitFor(PATIENCE);
  // The device's own page after a first sign-in: these touches would land on it.
  const verified = page.getByText('Device Verified', { exact: true });
  await verified
    .waitFor({ timeout: 20_000 })
    .then(() => page.getByRole('button', { name: 'Done', exact: true }).click())
    .then(() => verified.waitFor({ state: 'detached', ...PATIENCE }))
    .catch(() => undefined);
  await sleep(500);

  // Where a point of the page is on the screen: Android's own touch at the
  // middle of the screen, seen by the page, gives the offset.
  const [width, height] = (await shell('wm size'))
    .match(/(\d+)x(\d+)\s*$/m)
    .slice(1)
    .map(Number);
  await page.evaluate(() => {
    window.addEventListener(
      'pointerdown',
      (event) => {
        /** @type {any} */ (window).touchProbe = { x: event.clientX, y: event.clientY };
      },
      { capture: true, once: true }
    );
  });
  const probe = [Math.round(width / 2), Math.round(height / 2)];
  await shell(`input motionevent DOWN ${probe[0]} ${probe[1]}`);
  await shell(`input motionevent CANCEL ${probe[0]} ${probe[1]}`);
  const seen = await page.waitForFunction(
    () => /** @type {any} */ (window).touchProbe,
    null,
    PATIENCE
  );
  const { x: seenX, y: seenY } = await seen.jsonValue();
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  const offset = [probe[0] - seenX * ratio, probe[1] - seenY * ratio];
  /**
   * The screen point of a place in an element, by its share of the width.
   * @returns {Promise<[number, number]>}
   */
  const pointOn = async (locator, share = 0.75) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'not on screen');
    return [
      Math.round((box.x + box.width * share) * ratio + offset[0]),
      Math.round((box.y + box.height / 2) * ratio + offset[1]),
    ];
  };
  const px = (cssPixels) => Math.round(cssPixels * ratio);
  const swipe = ([x, y], dx, dy, ms = 300) =>
    shell(`input swipe ${x} ${y} ${x + px(dx)} ${y + px(dy)} ${ms}`);
  const hideKeyboard = async () => {
    // Answering puts the caret into the composer, which opens the keyboard.
    await sleep(900);
    if ((await shell('dumpsys input_method')).includes('mInputShown=true')) {
      await shell('input keyevent KEYCODE_BACK');
      await sleep(700);
    }
  };
  const open = async () => {
    const [x, y] = await pointOn(listed, 0.5);
    await shell(`input tap ${x} ${y}`);
    await rowOf(MINE).waitFor(PATIENCE);
    await eventually(async () => (await contentX()) === 0, PATIENCE);
    await sleep(800);
  };
  const replyTo = async (text) => {
    await replyBar.waitFor(PATIENCE);
    await eventually(
      async () => (await replyBar.locator('xpath=..').innerText()).includes(text),
      PATIENCE
    );
    await icon.waitFor({ state: 'detached', ...PATIENCE });
  };
  const cancelReply = async () => {
    await replyBar.click();
    await replyBar.waitFor({ state: 'detached', ...PATIENCE });
    await hideKeyboard();
  };
  const noReply = async (why) => {
    await sleep(700);
    assert.equal(await replyBar.count(), 0, why);
    assert.equal(await icon.count(), 0, why);
  };
  console.log(`signed in: screen ${width}x${height}, ratio ${ratio}, page at ${offset.join(',')}`);
  await open();

  const recording = shots
    ? phone.shell(
        'screenrecord --time-limit 25 --bit-rate 8000000 /sdcard/Download/swipe-reply.mp4'
      )
    : undefined;
  await sleep(1_000);

  // A swipe answers; a short one does not.
  await swipe(await pointOn(rowOf(THEIRS)), -40, 2, 400);
  await noReply('a short swipe answered');
  await swipe(await pointOn(rowOf(THEIRS)), -110, 5, 500);
  await replyTo(THEIRS);
  await sleep(600);
  await cancelReply();
  await swipe(await pointOn(rowOf(MINE)), -110, 5, 500);
  await replyTo(MINE);
  await sleep(600);
  await cancelReply();
  console.log('CASE a swipe answers, a short one does not: pass');

  // Held: aside with its icon, felt once.
  // Android's own log of vibrations: those the app itself asked for, not those
  // of its notifications. Old ones drop out of it, so new lines are counted.
  const vibrations = async () =>
    (await shell('dumpsys vibrator_manager'))
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes(`${pkg} (uid=`) && !line.includes('usage: NOTIFICATION'));
  const before = new Set(await vibrations());
  const [x, y] = await pointOn(rowOf(THEIRS));
  await shell(`input motionevent DOWN ${x} ${y}`);
  for (let step = 1; step <= 9; step += 1) {
    await shell(`input motionevent MOVE ${x - px(step * 10)} ${y}`);
    if (step === 4) await capture('android-half');
  }
  assert.equal(await icon.getAttribute('data-armed'), 'true');
  await sleep(300);
  await capture('android-armed');
  await shell(`input motionevent UP ${x - px(90)} ${y}`);
  await replyTo(THEIRS);
  await sleep(700);
  await capture('android-reply');
  const felt = [...new Set(await vibrations())].filter((line) => !before.has(line));
  console.log(`haptics: ${felt.join(' || ') || 'none'}`);
  if (felt.length === 0) console.log(await shell('date; dumpsys vibrator_manager | tail -40'));
  assert.equal(felt.length, 1, 'passing the threshold was not felt as one vibration');
  await cancelReply();
  console.log('CASE held, it shows the icon and is felt once: pass');

  if (recording) {
    await recording;
    writeFileSync(
      `${shots}/swipe-reply.mp4`,
      await phone
        .shell('base64 /sdcard/Download/swipe-reply.mp4')
        .then((data) => Buffer.from(data.toString(), 'base64'))
    );
    await shell('rm -f /sdcard/Download/swipe-reply.mp4');
  }

  // Scrolling with a drift to the left.
  const scrollTop = () => timeline.evaluate((element) => element.scrollTop);
  const bottom = await scrollTop();
  await swipe(await pointOn(rowOf('Tide table, page 25'), 0.8), -90, 260, 350);
  await eventually(async () => (await scrollTop()) < bottom - 100, PATIENCE);
  await sleep(1_500);
  await noReply('a scroll answered');
  await timeline.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await sleep(700);
  console.log('CASE a scroll that drifts left scrolls: pass');

  const code = rowOf('const route').locator('[data-code-scroll]');
  await swipe(await pointOn(code), -150, 2, 300);
  await eventually(
    async () => (await code.evaluate((element) => element.scrollLeft)) > 60,
    PATIENCE
  );
  await noReply('a code block answered');
  console.log('CASE a code block scrolls sideways: pass');

  const [tapX, tapY] = await pointOn(rowOf(MINE), 0.5);
  await shell(`input tap ${tapX} ${tapY} & sleep 0.12; input tap ${tapX} ${tapY}; wait`);
  await replyTo(MINE);
  await cancelReply();
  console.log('CASE two taps still answer: pass');

  // To the right: the list.
  await swipe(await pointOn(rowOf(MINE), 0.3), 230, 4, 250);
  await eventually(async () => (await contentX()) > 200, PATIENCE);
  assert.equal(await replyBar.count(), 0);
  console.log('CASE a swipe to the right goes back to the list: pass');

  // The system's back gesture from the right edge, over a message.
  if ((await shell('settings get secure navigation_mode')).trim() === '2') {
    await open();
    const [, edgeY] = await pointOn(rowOf(MINE));
    await shell(`input swipe ${width - 2} ${edgeY} ${width - px(150)} ${edgeY} 200`);
    await eventually(
      async () => (await timeline.count()) === 0 || (await contentX()) > 200,
      PATIENCE
    );
    assert.equal(await replyBar.count(), 0, 'the back gesture answered');
    console.log('CASE the back gesture from the right edge goes back: pass');
  } else {
    console.log('CASE the back gesture from the right edge: skipped, the device has buttons');
  }
};

let failed = false;
try {
  await run();
  assert.deepEqual(errors, [], 'page errors');
  console.log('android swipe-reply: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await capture('android-swipe-reply-failure').catch(() => undefined);
} finally {
  await phone.close();
}
process.exit(failed ? 1 : 0);
