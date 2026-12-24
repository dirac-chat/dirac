// A picture tapped open on the Android app never brings up the keyboard,
// whatever the composer was doing before the tap, and closing the viewer
// does not bring it up either. Touches are Android's own (`input`), the
// keyboard is the device's soft keyboard (shown also with a hardware one),
// and "shown" is what Android's input method service says.
//
// Each case prepares the composer, taps the picture, and records whether
// the keyboard is up over the viewer and whether the composer holds the
// focus; a table of all cases is printed before the verdict.
//
// Then messages are edited in the message box, on the same keyboard: an edit
// left open is there again when the room is, and it never opens under a
// message that is being written.
//
// It needs the test app (`chat.dirac.dev`, WebView debugging on) installed
// and started with fresh data on the device adb sees (ANDROID_SERIAL picks
// one), the homeserver reachable from it (`adb reverse`) and two accounts.
// ANDROID_TEST_SCREENSHOTS names a directory for captures.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  png,
} from './support/homeserver.mjs';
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
const LAST = 'See you at the lighthouse';

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
const room = await me.createRoom({ name: 'Lighthouse', preset: 'public_chat' });
await friend.join(room);
for (let index = 1; index <= 6; index += 1) {
  await friend.send(room, `Beacon log, entry ${index}`);
}
const picture = await friend.upload(png(320, [40, 120, 200]));
await friend.sendEvent(room, 'm.room.message', {
  msgtype: 'm.image',
  body: 'beacon.png',
  url: picture,
  info: { w: 320, h: 320, mimetype: 'image/png' },
});
await friend.send(room, LAST);
const elsewhere = await me.createRoom({ name: 'Boathouse', preset: 'public_chat' });

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
await phone.shell(`pm grant ${pkg} android.permission.POST_NOTIFICATIONS`).catch(() => undefined);
const shell = async (command) => (await phone.shell(command)).toString();
// The emulator has a hardware keyboard; the soft one is what users see.
const imeSetting = (await shell('settings get secure show_ime_with_hard_keyboard')).trim();
await shell('settings put secure show_ime_with_hard_keyboard 1');
const page = await (await phone.webView({ pkg })).page();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const capture = async (name) => {
  if (!shots) return;
  writeFileSync(`${shots}/${name}.png`, await phone.screenshot());
};

const run = async () => {
  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);
  await page.addLocatorHandler(
    page.getByText('Load media automatically on mobile data?'),
    async () => {
      await page.getByRole('button', { name: 'Always', exact: true }).click();
    }
  );
  await page.locator('input[name="usernameInput"]').waitFor(PATIENCE);
  await page.evaluate(
    (hash) => {
      window.location.hash = hash;
    },
    `#/login/${encodeURIComponent(homeserver)}/`
  );
  await page.waitForFunction(
    (hs) =>
      Array.from(document.querySelectorAll('input')).some((input) => input.value === hs) &&
      !document.body.innerText.includes('Looking for homeserver') &&
      !document.querySelector('[aria-label="Looking for homeserver"]'),
    homeserver,
    PATIENCE
  );
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const listed = page.getByTestId('home-room-list').locator(`[data-room-id="${room}"]`);
  const timeline = page.getByTestId('timeline');
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const image = timeline.locator('img[alt="beacon.png"]').first();
  const closeViewer = page.getByRole('button', { name: 'Close image viewer' }).first();
  const replyBar = page.getByRole('button', { name: 'Cancel reply' });
  await listed.waitFor(PATIENCE);
  const verified = page.getByText('Device Verified', { exact: true });
  await verified
    .waitFor({ timeout: 20_000 })
    .then(() => page.getByRole('button', { name: 'Done', exact: true }).click())
    .then(() => verified.waitFor({ state: 'detached', ...PATIENCE }))
    .catch(() => undefined);
  await sleep(500);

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
  const pointOn = async (locator, share = 0.5) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'not on screen');
    return [
      Math.round((box.x + box.width * share) * ratio + offset[0]),
      Math.round((box.y + box.height / 2) * ratio + offset[1]),
    ];
  };
  const tap = async (locator) => {
    const [x, y] = await pointOn(locator);
    await shell(`input tap ${x} ${y}`);
  };
  const keyboardShown = async () =>
    (await shell('dumpsys input_method')).includes('mInputShown=true');
  const composerFocused = () =>
    page.evaluate(() => !!document.activeElement?.closest('[data-editable-name="RoomInput"]'));
  const viewerOpen = async () => (await closeViewer.count()) > 0;

  // Opening the room.
  {
    const [x, y] = await pointOn(listed);
    await shell(`input tap ${x} ${y}`);
  }
  await timeline.locator('[data-item-id]', { hasText: LAST }).first().waitFor(PATIENCE);
  await page.waitForFunction(
    () => {
      const img = document.querySelector('[data-testid="timeline"] img[alt="beacon.png"]');
      return img && img.complete && img.naturalWidth > 0;
    },
    null,
    PATIENCE
  );
  await sleep(1_000);

  const settle = async () => {
    if (await viewerOpen()) {
      await shell('input keyevent KEYCODE_BACK');
      await closeViewer.waitFor({ state: 'detached', ...PATIENCE });
    }
    if (await keyboardShown()) {
      await shell('input keyevent KEYCODE_BACK');
      await sleep(700);
    }
    if ((await replyBar.count()) > 0) await replyBar.click();
    await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.blur?.());
    await sleep(500);
  };
  const keyboardUp = async () => {
    await tap(composer);
    await eventually(keyboardShown, { timeout: 10_000 });
    await sleep(400);
  };
  const clearComposer = async () => {
    if (!(await composer.innerText()).trim()) return;
    await tap(composer);
    await sleep(400);
    await shell(`input keyevent KEYCODE_MOVE_END ${'67 '.repeat(30)}`);
    await sleep(300);
  };

  // Glide typing on the soft keyboard, as swipe keyboards do: the word stays
  // composing until the next one. Keys by their place on a QWERTY layout.
  const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
  // Gboard's QWERTY rows on a phone in portrait, as shares of the screen.
  const ROW_Y = [0.715, 0.779, 0.844];
  const ROW_X = [0.5, 1.04, 2.02];
  const keyAt = (letter) => {
    const row = ROWS.findIndex((one) => one.includes(letter));
    const index = ROWS[row].indexOf(letter);
    return [Math.round((width * (index + ROW_X[row])) / 10), Math.round(height * ROW_Y[row])];
  };
  const glide = async (word) => {
    const points = [...word].map((letter) => keyAt(letter));
    const [first] = points;
    await shell(`input motionevent DOWN ${first[0]} ${first[1]}`);
    let at = first;
    for (const next of points.slice(1)) {
      for (let step = 1; step <= 4; step += 1) {
        const x = Math.round(at[0] + ((next[0] - at[0]) * step) / 4);
        const y = Math.round(at[1] + ((next[1] - at[1]) * step) / 4);
        await shell(`input motionevent MOVE ${x} ${y}`);
      }
      at = next;
    }
    await shell(`input motionevent UP ${at[0]} ${at[1]}`);
  };
  await page.evaluate(() => {
    const state = { composing: false };
    Object.assign(window, { compositionState: state });
    document.addEventListener('compositionstart', () => (state.composing = true), true);
    document.addEventListener('compositionend', () => (state.composing = false), true);
  });
  const composerState = () =>
    page.evaluate(
      () =>
        `text "${
          document.querySelector('[data-editable-name="RoomInput"]')?.textContent ?? ''
        }", composing ${/** @type {any} */ (window).compositionState.composing}`
    );
  console.log(`input method: ${(await shell('settings get secure default_input_method')).trim()}`);

  /** @type {Record<string, () => Promise<void>>} */
  const before = {
    'composer never touched': async () => {},
    'composer focused, keyboard put away with Back': async () => {
      await keyboardUp();
      await shell('input keyevent KEYCODE_BACK');
      await sleep(800);
      assert.equal(await keyboardShown(), false, 'Back did not put the keyboard away');
    },
    'keyboard up, nothing typed': keyboardUp,
    'keyboard up, a word being composed': async () => {
      await keyboardUp();
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.imeSetComposition', {
        text: 'harb',
        selectionStart: 4,
        selectionEnd: 4,
      });
      await cdp.detach();
      await sleep(300);
    },
    'keyboard up, a word glide-typed and still composing': async () => {
      await keyboardUp();
      await glide('the');
      await sleep(600);
    },
    'a word glide-typed, keyboard put away with Back': async () => {
      await keyboardUp();
      await glide('the');
      await sleep(600);
      await shell('input keyevent KEYCODE_BACK');
      await sleep(800);
    },
    'keyboard up, text typed': async () => {
      await keyboardUp();
      await shell('input text "meet%sat%sthe%spier"');
      await sleep(400);
    },
    'text typed, keyboard put away with Back': async () => {
      await keyboardUp();
      await shell('input text "low%stide"');
      await sleep(300);
      await shell('input keyevent KEYCODE_BACK');
      await sleep(800);
    },
    'just after closing the viewer': async () => {
      await keyboardUp();
      await shell('input keyevent KEYCODE_BACK');
      await sleep(600);
      await tap(image);
      await closeViewer.waitFor(PATIENCE);
      await sleep(800);
      await shell('input keyevent KEYCODE_BACK');
      await closeViewer.waitFor({ state: 'detached', ...PATIENCE });
      await sleep(300);
    },
  };

  const results = [];
  const check = async (name, open) => {
    await open();
    await eventually(viewerOpen, { timeout: 15_000 }).catch(() => undefined);
    let keyboard = false;
    let focused = false;
    // Late focus calls come within a moment; watch for two seconds.
    for (let sample = 0; sample < 8; sample += 1) {
      await sleep(250);
      keyboard ||= await keyboardShown();
      focused ||= await composerFocused();
    }
    const opened = await viewerOpen();
    const replied = (await replyBar.count()) > 0;
    if (keyboard) await capture(`image-keyboard-${results.length}`);
    let keyboardAfterClose = false;
    if (opened) {
      if (keyboard) {
        await shell('input keyevent KEYCODE_BACK');
        await sleep(700);
      }
      if (await viewerOpen()) {
        await shell('input keyevent KEYCODE_BACK');
        await closeViewer.waitFor({ state: 'detached', ...PATIENCE });
      }
      for (let sample = 0; sample < 6; sample += 1) {
        await sleep(250);
        keyboardAfterClose ||= await keyboardShown();
      }
    }
    results.push({ name, opened, keyboard, focused, replied, keyboardAfterClose });
    console.log(
      `CASE ${name}: viewer ${opened ? 'open' : 'NOT OPEN'}, keyboard ${
        keyboard ? 'UP' : 'down'
      }, composer ${focused ? 'FOCUSED' : 'not focused'}, reply ${
        replied ? 'SET' : 'none'
      }, after closing ${keyboardAfterClose ? 'KEYBOARD UP' : 'down'}`
    );
    await settle();
  };

  for (const [name, prepare] of Object.entries(before)) {
    await clearComposer();
    await settle();
    await check(name, async () => {
      await prepare();
      console.log(
        `  before the tap: ${await composerState()}, keyboard ${
          (await keyboardShown()) ? 'up' : 'down'
        }`
      );
      await capture(`before-${name.replace(/[^a-z]+/g, '-')}`);
      await tap(image);
    });
  }
  await clearComposer();
  await settle();
  await check('two quick taps on the picture', async () => {
    const [x, y] = await pointOn(image);
    await shell(`input tap ${x} ${y} & sleep 0.12; input tap ${x} ${y}; wait`);
  });
  await check('composer focused and put away, two quick taps', async () => {
    await before['composer focused, keyboard put away with Back']();
    const [x, y] = await pointOn(image);
    await shell(`input tap ${x} ${y} & sleep 0.12; input tap ${x} ${y}; wait`);
  });

  const bad = results.filter(
    (one) => !one.opened || one.keyboard || one.focused || one.replied || one.keyboardAfterClose
  );
  console.log(`image-keyboard: ${results.length - bad.length} of ${results.length} cases clean`);
  assert.deepEqual(
    bad.map((one) => one.name),
    [],
    'the keyboard came up, the composer took the focus or a reply was set'
  );

  // ---- editing in the message box

  const OIL = 'Bring the lamp oil';
  const WICK = 'And the spare wick';
  const oil = await me.send(room, OIL);
  const wick = await me.send(room, WICK);
  const rowOf = (text) => timeline.locator('[data-item-id]', { hasText: text }).last();
  const isEdited = page.getByText('Editing Message', { exact: true });
  const boxText = async () => (await composer.innerText()).replaceAll('\uFEFF', '').trim();
  const holds = (text) => eventually(async () => (await boxText()) === text, PATIENCE);
  const editOf = async (eventId) =>
    (await friend.latest(room, 30)).find(
      (event) =>
        event.content?.['m.relates_to']?.rel_type === 'm.replace' &&
        event.content['m.relates_to'].event_id === eventId
    )?.content['m.new_content'].body;
  const goTo = async (roomId, name) => {
    await page.evaluate(
      (hash) => {
        window.location.hash = hash;
      },
      `#/home/${encodeURIComponent(roomId)}/`
    );
    await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
    await composer.waitFor(PATIENCE);
  };
  const startEdit = async (text) => {
    if (await keyboardShown()) {
      await shell('input keyevent KEYCODE_BACK');
      await sleep(700);
    }
    const [x, y] = await pointOn(rowOf(text).getByText(text).last());
    await shell(`input swipe ${x} ${y} ${x} ${y} 900`);
    const choice = page.getByRole('button', { name: 'Edit Message', exact: true });
    await choice.waitFor(PATIENCE);
    await sleep(500);
    await tap(choice);
    await isEdited.waitFor(PATIENCE);
    await holds(text);
    await sleep(500);
    if (!(await keyboardShown())) await keyboardUp();
    await shell('input keyevent KEYCODE_MOVE_END');
  };
  const send = page.getByRole('button', { name: 'Send', exact: true }).last();

  await clearComposer();
  await settle();
  await rowOf(WICK).waitFor(PATIENCE);
  await startEdit(OIL);
  await shell('input text "%stonight"');
  await holds(`${OIL} tonight`);
  await goTo(elsewhere, 'Boathouse');
  assert.equal(await isEdited.count(), 0);
  await goTo(room, 'Lighthouse');
  await isEdited.waitFor(PATIENCE);
  await holds(`${OIL} tonight`);
  await capture('edit-there-again');
  await tap(send);
  await eventually(async () => (await editOf(oil)) === `${OIL} tonight`, PATIENCE);
  await isEdited.waitFor({ state: 'detached', ...PATIENCE });
  console.log('EDIT left open: there again with its words, and saved');

  // A message is begun, then one edit is left for another, and that one is
  // canceled: the message is back in the box, and the edit left open waits
  // while it is written to its end, with a line that offers to go on with it.
  await tap(composer);
  await eventually(keyboardShown, { timeout: 10_000 });
  await shell('input text "Dear%s"');
  await eventually(async () => (await boxText()) === 'Dear', PATIENCE);
  await startEdit(`${OIL} tonight`);
  await shell('input text "%splease"');
  await holds(`${OIL} tonight please`);
  await startEdit(WICK);
  await shell('input text "%stoo"');
  await holds(`${WICK} too`);
  await tap(page.getByRole('button', { name: 'Cancel editing', exact: true }));
  await isEdited.waitFor({ state: 'detached', ...PATIENCE });
  await holds('Dear');
  const goOn = page.getByRole('button', { name: 'Continue Editing', exact: true });
  await goOn.waitFor(PATIENCE);
  await sleep(2_000);
  assert.equal(await isEdited.count(), 0, 'the edit took the place of a message begun');
  if (!(await keyboardShown())) await keyboardUp();
  await shell('input keyevent KEYCODE_MOVE_END');
  await glide('the');
  await sleep(2_000);
  assert.equal(await isEdited.count(), 0, 'the edit opened under what was written');
  const written = await boxText();
  assert.match(written, /^Dear\s+the$/i);
  await capture('edit-waits');
  await tap(send);
  await eventually(
    async () => (await friend.latest(room, 10)).some((event) => event.content?.body === written),
    PATIENCE
  );
  await sleep(1_000);
  assert.equal(await composerFocused(), true, 'the box lost the keyboard');
  assert.equal(await isEdited.count(), 0, 'the edit opened in the box still in use');
  // Nor once it is left, by a tap beside it with the keyboard away: only by the line.
  if (await keyboardShown()) {
    await shell('input keyevent KEYCODE_BACK');
    await sleep(700);
  }
  await tap(rowOf(written));
  await sleep(2_000);
  assert.equal(await isEdited.count(), 0, 'the edit opened by itself');
  await tap(goOn);
  await isEdited.waitFor(PATIENCE);
  await holds(`${OIL} tonight please`);
  await capture('edit-opens-later');
  await tap(send);
  await eventually(async () => (await editOf(oil)) === `${OIL} tonight please`, PATIENCE);
  assert.equal(await editOf(wick), undefined);
  console.log('EDIT kept back while a message was written, and open once asked for');
};

let failed = false;
try {
  await run();
  assert.deepEqual(errors, [], 'page errors');
  console.log('android image-keyboard: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await capture('android-image-keyboard-failure').catch(() => undefined);
} finally {
  await shell(
    `settings put secure show_ime_with_hard_keyboard ${imeSetting === '1' ? 1 : 0}`
  ).catch(() => undefined);
  await phone.close();
}
process.exit(failed ? 1 : 0);
