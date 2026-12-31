// The message box in Android's own WebView with an on-screen keyboard that
// keeps the word being written, signs and all, in composition, as SwiftKey
// and others do. The keyboard is one of the tests' own
// (`support/test-keyboard`), which does to the box what it is told: Android's
// own calls of an input method, not made-up events of the page.
//
// It needs a device adb sees (ANDROID_SERIAL picks one), the APK that
// `support/test-keyboard/build.sh` makes (ANDROID_TEST_KEYBOARD_APK) and a dev
// server of the web client (TEXT_EDITOR_TEST_URL). COMPOSING_ONLY runs only
// the checks whose name contains it, COMPOSING_PART (`1/2`) a share of them.
// ANDROID_TEST_SCREENSHOTS names a directory for a picture of each failure.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { _android as android } from 'playwright-core';
import { androidDevices } from './support/androidDevice.mjs';
import { TextEditor, eventually } from './support/textEditor.mjs';

const base = process.env.TEXT_EDITOR_TEST_URL ?? 'http://127.0.0.1:8099';
const apk = process.env.ANDROID_TEST_KEYBOARD_APK;
const serial = process.env.ANDROID_SERIAL;
const shots = process.env.ANDROID_TEST_SCREENSHOTS;
const only = process.env.COMPOSING_ONLY;
const [part, parts] = (process.env.COMPOSING_PART ?? '1/1').split('/').map(Number);
if (!apk) {
  console.log('skipped: ANDROID_TEST_KEYBOARD_APK is not set');
  process.exit(0);
}
const PKG = 'chat.dirac.testkeyboard';
const IME = `${PKG}/.Keyboard`;

const phones = await androidDevices(android);
const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
if (!phone) throw new Error(serial ? `no Android device ${serial}` : 'no Android device');
const adb = (...args) =>
  execFileSync('adb', ['-s', phone.serial(), ...args], { encoding: 'utf8', timeout: 60_000 });
const shell = (command) => adb('shell', command);

const setting = (name) => shell(`settings get secure ${name}`).trim();
const before = {
  ime: setting('default_input_method'),
  hard: setting('show_ime_with_hard_keyboard'),
};
const { port } = new URL(base);

/** What the keyboard does, step by step without a pause; a space is written "_". */
const keyboard = (steps) => {
  const said = shell(`am broadcast -a ${PKG}.DO --es steps '${steps}'`);
  assert.match(said, /data="(?!no field|unknown)/, `${steps}: ${said}`);
};
/** Whether the keyboard on the screen is the tests' own, and has the box. */
const keyboardIsUp = () =>
  shell('dumpsys input_method').includes('mInputShown=true') &&
  /data="true"/.test(shell(`am broadcast -a ${PKG}.DO --es steps finish`));
/** Has Android take the tests' keyboard, also where it believes that it has it. */
const chooseKeyboard = () => {
  shell(`ime enable ${IME}`);
  if (setting('default_input_method') === IME) shell(`ime set ${before.ime}`);
  shell(`ime set ${IME}`);
};
/** Empties the box, with nothing left in composition. */
const empty = async (editor) => {
  keyboard('finish');
  await editor.fill([['p', '']]);
  await pause();
  await editor.offersNothing();
};
/** A pause as between two presses of a person, longer than Slate waits for anything. */
const pause = () => sleep(300);
/** Writes a word letter by letter, all of it in composition. */
const compose = async (word, from = 1) => {
  for (let end = from; end <= word.length; end += 1) {
    keyboard(`compose:${word.slice(0, end)}`);
    await pause();
  }
};

/** Where the page begins on the screen, and how many of its dots a pixel takes. */
let place;
const findPlace = async (page) => {
  await page.evaluate(() => {
    window.addEventListener(
      'pointerdown',
      (event) => {
        Object.assign(window, { touchProbe: [event.clientX, event.clientY] });
      },
      { capture: true, once: true }
    );
  });
  const [x, y] = shell('wm size')
    .match(/(\d+)x(\d+)\s*$/m)
    .slice(1)
    .map((length) => Math.round(Number(length) / 3));
  shell(`input motionevent DOWN ${x} ${y}`);
  shell(`input motionevent CANCEL ${x} ${y}`);
  const seen = await page.waitForFunction(() => /** @type {any} */ (window).touchProbe);
  const [seenX, seenY] = await seen.jsonValue();
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  place = { ratio, left: x - seenX * ratio, top: y - seenY * ratio };
};
/** A touch as Android makes it: Chromium ends the word being composed there. */
const tap = async (locator) => {
  await locator.waitFor();
  const box = await locator.boundingBox();
  const x = Math.round((box.x + box.width / 2) * place.ratio + place.left);
  const y = Math.round((box.y + box.height / 2) * place.ratio + place.top);
  shell(`input tap ${x} ${y}`);
};

const SIGNS = [
  ['@', 'bra', 'Mentions', '[mention @bram:example.org]'],
  ['#', 'gard', 'Rooms', '[mention #garden:example.org]'],
  [':', 'seedl', 'Emojis', '[emoji 🌱]'],
  ['/', 'shru', 'Commands', '[command shrug]'],
];

const checks = [];
const check = (name, view, run) => checks.push({ name, view, run });

for (const view of ['room', 'edit']) {
  check(`each sign opens its list as the first of the ${view} box`, view, async (editor) => {
    for (const [sign, letters, heading, piece] of SIGNS) {
      // An edit cannot become a command.
      if (view === 'edit' && sign === '/') continue;
      await empty(editor);
      keyboard(`compose:${sign}`);
      await editor.offers(heading);
      await compose(sign + letters, 2);
      await editor.offers(heading);
      await eventually(async () => (await editor.names()).length, 1, `${sign}${letters}`);
      const row = editor.menu.getByRole('button').first();
      // Over the edit box, the harness page has no room for the list.
      if (view === 'room') await tap(row);
      else await row.evaluate((button) => button.click());
      await editor.has([['p', `${piece} `]]);
      await editor.offersNothing();
      // What is written next goes behind it.
      await compose('so');
      keyboard('commit:so_');
      await editor.has([['p', `${piece} so `]]);
    }
  });
}

check('the list follows the word as it is deleted and written again', 'room', async (editor) => {
  await empty(editor);
  await compose('@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
  keyboard('compose:@br');
  await editor.offers('Mentions');
  keyboard('compose:@');
  await editor.offers('Mentions');
  // The last of it goes: a keyboard ends the word with nothing in it.
  keyboard('compose:|finish');
  await editor.offersNothing();
  await editor.has([['p', '']]);
  keyboard('compose:@');
  await editor.offers('Mentions');
  // A space ends the word.
  keyboard('commit:@_');
  await editor.offersNothing();
  await editor.has([['p', '@ ']]);
  keyboard('compose:@');
  await editor.offers('Mentions');
  keyboard('compose:|finish');
  await editor.offersNothing();
  await editor.has([['p', '@ ']]);
  // Deleted back to the sign, which the keyboard takes up again.
  keyboard('delete:1,0|region:0,1');
  await editor.offers('Mentions');
  keyboard('compose:@b');
  await eventually(() => editor.names(), ['Bram Tenfold', 'Robin Vale']);
});

check('a sign that is not composed opens it as well', 'room', async (editor) => {
  await empty(editor);
  keyboard('commit:@');
  await editor.offers('Mentions');
  // The other layout comes, and the keyboard takes up the word.
  keyboard('finish|region:0,1');
  await pause();
  await editor.offers('Mentions');
  await compose('@bra', 2);
  await eventually(() => editor.names(), ['Bram Tenfold']);
  keyboard('delete:1,0');
  await pause();
  keyboard('key:KEYCODE_DEL');
  await eventually(() => editor.names(), ['Bram Tenfold', 'Robin Vale']);
});

check('it opens at the start of a further line', 'room', async (editor) => {
  await empty(editor);
  await editor.fill([
    ['p', 'one'],
    ['p', ''],
  ]);
  await pause();
  await compose('@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
  await tap(editor.menu.getByRole('button').first());
  await editor.has([
    ['p', 'one'],
    ['p', '[mention @bram:example.org] '],
  ]);
});

check('in the middle of a message, what follows goes behind it too', 'room', async (editor) => {
  await empty(editor);
  keyboard('commit:Hi_');
  await pause();
  await compose('@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
  await tap(editor.menu.getByRole('button').first());
  await editor.has([['p', 'Hi [mention @bram:example.org] ']]);
  await eventually(() => editor.shownText(), 'Hi @Bram Tenfold');
  await compose('so');
  keyboard('commit:so_');
  await editor.has([['p', 'Hi [mention @bram:example.org] so ']]);
});

check('it opens after a message was sent', 'room', async (editor) => {
  await empty(editor);
  await compose('hello');
  await tap(editor.button('Send'));
  const [message] = await editor.sent(1);
  assert.equal(message.body, 'hello');
  await editor.has([['p', '']]);
  // Also where the word was not the first.
  keyboard('commit:well_');
  await pause();
  await compose('done');
  await tap(editor.button('Send'));
  assert.equal((await editor.sent(2))[1].body, 'well done');
  await editor.has([['p', '']]);
  await eventually(() => editor.shownText(), '', 'nothing of it is left on the page');
  await pause();
  await compose('@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
  await tap(editor.menu.getByRole('button').first());
  await editor.has([['p', '[mention @bram:example.org] ']]);
  await tap(editor.button('Send'));
  assert.deepEqual((await editor.sent(3))[2]['m.mentions'], { user_ids: ['@bram:example.org'] });
});

check('it opens after a reply was begun', 'room', async (editor) => {
  await empty(editor);
  await editor.page.evaluate(() => window.startReply());
  await editor.button('Cancel reply').waitFor();
  await editor.focused();
  await compose('@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
});

check('a draft opens nothing until it is written in', 'room', async (editor) => {
  await empty(editor);
  keyboard('commit:Hi_');
  await pause();
  await compose('@br');
  await editor.offers('Mentions');
  await editor.page.reload();
  await editor.field.waitFor();
  await editor.has([['p', 'Hi @br']]);
  await pause();
  await editor.offersNothing();
  await tap(editor.field);
  await editor.focused();
  await pause();
  await editor.offersNothing();
  keyboard('select:6,6|region:3,6|compose:@bra');
  await eventually(() => editor.names(), ['Bram Tenfold']);
});

check('Enter sends the word that was in composition until then', 'room', async (editor) => {
  await empty(editor);
  await compose('hello');
  keyboard('finish|key:KEYCODE_ENTER');
  assert.equal((await editor.sent(1))[0].body, 'hello');
  await editor.has([['p', '']]);
});

check('others are told at once that a first word is written', 'room', async (editor) => {
  await empty(editor);
  await compose('hel');
  const told = await editor.call('typing');
  assert.equal(told.at(-1), true, JSON.stringify(told));
});

/** The box as a new page has it, with the keyboard on it. */
const openBox = async (page, view) => {
  const editor = new TextEditor(page.context(), page);
  await page.goto(`${base}/tests/text-editor.html?view=${view}`);
  await editor.field.waitFor({ timeout: 60_000 });
  // The box keeps what it holds as its page goes.
  await editor.call('fill', [['p', '']]);
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload();
  await editor.field.waitFor();
  if (!place) await findPlace(page);
  await tap(editor.field);
  await editor.focused();
  const until = Date.now() + 30_000;
  let asked = Date.now();
  while (!keyboardIsUp()) {
    assert.ok(Date.now() < until, `the keyboard did not come: ${setting('default_input_method')}`);
    await sleep(200);
    // Soon after its start Android can take its own keyboard again.
    if (Date.now() - asked > 3_000 || setting('default_input_method') !== IME) {
      console.log(`chosen again, Android had ${setting('default_input_method')}`);
      chooseKeyboard();
      await tap(editor.field);
      asked = Date.now();
    }
  }
  await pause();
  return editor;
};

const failed = [];
try {
  // One left by a run that was stopped has another key.
  if (shell(`pm list packages ${PKG}`).includes(PKG)) adb('uninstall', PKG);
  adb('install', apk);
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  shell('settings put secure show_ime_with_hard_keyboard 1');
  // Android takes a moment to see a new input method.
  await eventually(() => shell('ime list -s -a').includes(IME), true, 'the keyboard is there');
  chooseKeyboard();
  shell(`am start -n ${PKG}/.Page --es url '${base}/tests/text-editor.html'`);
  // Playwright can wait forever for a page it meets while that is loading.
  await sleep(5_000);
  const page = await (await phone.webView({ pkg: PKG })).page();
  page.setDefaultTimeout(15_000);
  console.log(
    `Android ${shell('getprop ro.build.version.release').trim()}, ${await page.evaluate(
      () => navigator.userAgent.match(/Chrome\/\d+/)?.[0]
    )}`
  );
  for (const [index, { name, view, run }] of checks.entries()) {
    if ((only && !name.includes(only)) || index % parts !== part - 1) continue;
    const started = Date.now();
    try {
      const editor = await openBox(page, view);
      await run(editor);
      await editor.finish();
      console.log(`PASS ${name} (${Date.now() - started} ms)`);
    } catch (error) {
      failed.push(name);
      console.error(`FAIL ${name}`, error);
      if (shots) writeFileSync(`${shots}/composing-${index}.png`, await phone.screenshot());
    }
  }
} finally {
  try {
    shell(`ime set ${before.ime}`);
    shell(`settings put secure show_ime_with_hard_keyboard ${before.hard === '1' ? 1 : 0}`);
    adb('uninstall', PKG);
    adb('reverse', '--remove', `tcp:${port}`);
  } catch (error) {
    console.error('the device was not left as it was found', error);
  }
  await phone.close();
}
if (failed.length > 0) {
  console.error(`Failed: ${failed.join('; ')}`);
  process.exit(1);
}
console.log('android composing-keyboard: passed');
process.exit(0);
