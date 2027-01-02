// Typing in the iOS app: while a key is typed nothing on the screen moves, not
// by one pixel in one frame, and what is typed into stands above the keyboard.
// In an empty composer, in several lines, at the composer's largest height,
// while a message is edited, in a thread and in a dialog's field, with the
// device upright and on its side. A room and its composer stay in the window
// as they were once the keyboard is gone. Turned while the keyboard is open,
// the message box stands above it, or above its bar.
//
// It types on the on-screen keyboard, or with IOS_TEST_KEYBOARD=attached on a
// keyboard attached to the simulator (which must have one: Simulator, I/O,
// Keyboard, Connect Hardware Keyboard). iOS and iPadOS answer the two
// differently, and so do their versions (before 27.3 WebKit does not know
// `interactive-widget`): run it for both, on the oldest and the newest runtime.
// The accounts have no other sign-in: the question to verify would take the
// focus. The rest is as for `ios.app.mjs`, with one simulator.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { device } from './support/homeserver.mjs';
import { iosApp } from './support/iosApp.mjs';
import { scrubber } from './support/scrub.mjs';
import { eventually } from './support/webdriver.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const { IOS_TEST_IPAD: udid, IOS_TEST_APP: app } = process.env;
if (!homeserver || accounts.length < 2 || !udid || !app) {
  console.log(
    'skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS, IOS_TEST_IPAD and IOS_TEST_APP are needed'
  );
  process.exit(0);
}
const attached = process.env.IOS_TEST_KEYBOARD === 'attached';
const shots = process.env.IOS_TEST_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const { scrub } = scrubber(homeserver);
const PATIENCE = { timeout: 90_000 };
const COMPOSER = '[data-editable-name="RoomInput"]';

// A busy Mac takes its time with the keyboard.
const KEYBOARD_MS = 30_000;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// In the page: where everything is in this frame, and all the places it was in
// since the last look.
const WATCH = `
  if (!window.__places) {
    window.__places = [];
    window.__place = () => {
      const view = window.visualViewport;
      const field = document.activeElement;
      let box = field;
      // A long message scrolls inside the composer: its frame must stand still.
      while (box && box !== document.body && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      if (!box || box === document.body || !field.isContentEditable) box = field;
      const range = field?.isContentEditable && document.getSelection()?.rangeCount
        ? document.getSelection().getRangeAt(0).getClientRects()[0] : undefined;
      const caret = range?.height ? range : field?.getBoundingClientRect();
      const top = (el) => (el ? el.getBoundingClientRect().top : null);
      const frame = box?.getBoundingClientRect();
      return {
        page: [view.offsetTop, view.pageTop, window.scrollY, view.height],
        title: top(document.querySelector('[data-testid="room-title"]')),
        fieldTop: frame?.top, fieldBottom: frame?.bottom,
        caret: caret?.bottom, shown: view.height,
      };
    };
    let last = '';
    const look = () => {
      const { caret, ...place } = window.__place();
      const now = JSON.stringify(place);
      if (now !== last) window.__places.push(now);
      last = now;
      requestAnimationFrame(look);
    };
    look();
    // A page scrolled and put back within a frame is seen to shake all the
    // same: each such scroll says so.
    const scrolled = () => window.__places.push('"scrolled"');
    window.addEventListener('scroll', scrolled);
    window.visualViewport.addEventListener('scroll', scrolled);
  }
  return true;`;

// In the page: what became of the focus since a field was tapped.
const FOCUS = `
  let field;
  let seen = {};
  const within = (one) => !!field && (one === field || field.contains(one));
  const nameOf = (one) => one && one.nodeName + ' ' + (one.dataset?.editableName ?? one.getAttribute?.('aria-label') ?? '');
  window.__tapped = (one) => {
    field = one;
    seen = { came: within(document.activeElement), left: false, at: [] };
  };
  const note = (what, target) => seen.at?.push([Math.round(performance.now()), what, nameOf(target)]);
  document.addEventListener('focusin', ({ target }) => {
    note('in', target);
    if (within(target)) seen.came = true;
  }, true);
  document.addEventListener('focusout', ({ target }) => {
    note('out', target);
    if (within(target)) seen.left = true;
  }, true);
  window.__focus = () => ({
    ...seen,
    there: within(document.activeElement),
    sameField: !!field?.isConnected,
    has: nameOf(document.activeElement),
    pageHasFocus: document.hasFocus(),
    text: field?.value ??
      Array.from(field?.querySelectorAll('[data-slate-string]') ?? [], (one) => one.textContent).join(''),
  });
  return true;`;

// By their numbers among the keys of a keyboard (USB HID).
const KEY_A = 0x04;
const KEY_BACKSPACE = 0x2a;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const harbor = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
  await friend.join(harbor);
  for (let i = 0; i < 24; i += 1) await friend.send(harbor, `Boat ${i} is in`);
  const asked = await friend.send(harbor, 'Who has the rope?');
  await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Not me',
    'm.relates_to': { rel_type: 'm.thread', event_id: asked },
  });
  await me.send(harbor, 'I do');

  const it = await iosApp({
    url: process.env.APPIUM_URL ?? 'http://127.0.0.1:4723',
    udid,
    app,
    bundleId: process.env.IOS_TEST_BUNDLE ?? 'chat.dirac.dev',
    port: Number(process.env.IOS_TEST_PORT ?? 8101),
    derivedData: process.env.IOS_TEST_DERIVED_DATA,
    hardwareKeyboard: attached,
  });
  const shot = async (name) => {
    if (shots) writeFileSync(join(shots, `${name}.png`), await it.screenshot());
  };

  /** What the page says of the field that was tapped last. */
  const focus = () => it.js('return window.__focus()');
  /** Fails with all that tells a focus the app lost from a keyboard iOS does not show. */
  const giveUp = async (what, page) => {
    const name = what.replace(/[^a-z]+/gi, '-');
    await shot(`gave-up-${name}`).catch(() => undefined);
    const system = await it.outside(async () => ({
      question: await it.session.command('GET', '/alert/text').catch(() => null),
      keyboard: (await it.session.find('XCUIElementTypeKeyboard', 'class name')).length > 0,
    }));
    await it.toPage();
    assert.fail(`${what}: ${JSON.stringify({ page, system })}`);
  };
  /** The focus is in the field that was tapped, and never left it. */
  const keepsFocus = async () => {
    const page = await focus();
    if (page.left || (page.came && !page.there)) await giveUp('the field lost the focus', page);
    return page;
  };
  const keyOf = async (letter) => {
    const names = `@name="${letter}" or @name="${letter.toUpperCase()}"`;
    const [key] = await it.session.find(`//XCUIElementTypeKey[${names}]`, 'xpath');
    return key;
  };
  /** Waits for the keyboard on the screen, as long as the field has the focus for it. */
  const keyboardUp = async (letter) => {
    const until = Date.now() + KEYBOARD_MS;
    for (;;) {
      const page = await keepsFocus();
      const key = await it.outside(() => keyOf(letter));
      await it.toPage();
      if (key) return;
      if (Date.now() > until) await giveUp('no keyboard on the screen', page);
      await sleep(500);
    }
  };
  const typeKeys = async (letters) => {
    const before = (await keepsFocus()).text;
    if (attached) {
      await it.press(...Array.from(letters, (letter) => KEY_A + letter.charCodeAt(0) - 97));
      await sleep(300);
    } else {
      await it.outside(async () => {
        for (const letter of letters) {
          await it.session.click(await eventually(() => keyOf(letter), { what: `key ${letter}` }));
          await sleep(150);
        }
        await sleep(300);
      });
      await it.toPage();
    }
    const page = await keepsFocus();
    const typed = page.text.length - before.length;
    if (typed !== letters.length || !page.text.toLowerCase().includes(letters)) {
      await giveUp(`${letters} is not in the field`, page);
    }
  };
  const tap = async (css) => {
    const [x, y] = await it.js(
      `const field = document.querySelector(arguments[0]);
       window.__tapped(field);
       const box = field.getBoundingClientRect();
       return [box.x + Math.min(40, box.width / 2), box.y + box.height / 2];`,
      css
    );
    await it.outside(async () => {
      const [page] = await it.session.find('XCUIElementTypeWebView', 'class name');
      await it.native('tap', { elementId: page, x, y });
      await sleep(1_500);
    });
    await it.toPage();
    const until = Date.now() + KEYBOARD_MS;
    while (!(await keepsFocus()).came) {
      if (Date.now() > until) await giveUp('the tap gave no focus', await focus());
      await sleep(500);
    }
  };
  const place = () => it.js('return window.__place()');
  const places = () => it.js('const seen = window.__places.splice(0); return seen;');
  const blur = async () => {
    await it.js('document.activeElement?.blur()');
    await sleep(1_200);
  };

  const failures = [];
  const check = (ok, what, seen) => {
    console.log(`${ok ? 'ok ' : 'NOT'} ${what}${ok ? '' : ` ${JSON.stringify(seen)}`}`);
    if (!ok) failures.push(what);
  };
  /** Types into what has the focus and says whether anything moved. */
  const still = async (what) => {
    await places();
    await typeKeys('sea');
    const moved = await places();
    check(moved.length === 0, `${what}: nothing moves while typing`, moved.slice(0, 6));
    const now = await place();
    check(now.caret <= now.shown + 0.5, `${what}: the caret is above the keyboard`, now);
    check(now.page[0] === 0 && now.page[2] === 0, `${what}: the page is in its place`, now);
    await shot(`${what}`.replace(/[^a-z]+/gi, '-'));
  };
  const paste = (text) =>
    it.js(
      `const data = new DataTransfer();
       data.setData('text/plain', arguments[0]);
       document.activeElement.dispatchEvent(
         new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));`,
      text
    );
  const empty = async () => {
    await it.js(
      `document.querySelector(arguments[0]).focus();
       document.execCommand('selectAll'); document.execCommand('delete');`,
      COMPOSER
    );
    await sleep(500);
  };
  const press = (key) =>
    it.js(
      `document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
         { key: arguments[0], code: arguments[0], bubbles: true, cancelable: true,
           keyCode: arguments[1], which: arguments[1] }));`,
      key,
      { ArrowUp: 38, Escape: 27 }[key]
    );

  try {
    await it.toPage();
    await it.waitFor('input[name="usernameInput"]', 'the first login page');
    await it.js('location.hash = arguments[0]', `#/login/${encodeURIComponent(homeserver)}/`);
    await eventually(
      () =>
        it.js(
          `return !!document.querySelector('input[name="usernameInput"]') &&
             Array.from(document.querySelectorAll('input')).some((i) => i.value === arguments[0]) &&
             !document.querySelector('[aria-label="Looking for the homeserver…"]');`,
          homeserver
        ),
      { ...PATIENCE, what: "the homeserver's login form" }
    );
    await it.type('input[name="usernameInput"]', accounts[0].user);
    await it.type('input[name="passwordInput"]', accounts[0].password);
    await it.click('button[type="submit"]');
    await it.waitFor(`[data-room-id="${harbor}"]`, 'the room list');
    const openHarbor = async () => {
      await it.clickText(`[data-room-id="${harbor}"] *`, 'Harbor');
      await it.waitFor(COMPOSER);
      await sleep(1_500);
    };
    // iOS asks about notifications after the first sign-in, over the app. A press
    // while the question still comes up goes nowhere: it is answered until it is gone.
    const question = () => it.session.command('GET', '/alert/text').catch(() => undefined);
    await it.outside(async () => {
      await eventually(question, { ...PATIENCE, what: "iOS's question" });
      await eventually(
        async () => {
          await it
            .native('alert', { action: 'accept', buttonLabel: 'Allow' })
            .catch((error) => console.log(`not answered yet: ${scrub(error.message)}`));
          await sleep(1_500);
          if (!(await question())) return true;
          // By the button itself, where the driver's own way was of no use.
          const [allow] = await it.onScreen('//XCUIElementTypeButton[@name="Allow"]');
          if (allow) await it.session.click(allow).catch(() => undefined);
          await sleep(1_500);
          return !(await question());
        },
        { ...PATIENCE, what: "iOS's question to go" }
      );
    });
    await it.toPage();
    await openHarbor();
    await it.js(FOCUS);
    if (attached) {
      // Used last without a keyboard attached, iPadOS still brings up its own at
      // the first tap, and puts it away at the first key.
      await tap(COMPOSER);
      await it.press(KEY_A, KEY_BACKSPACE);
      await sleep(1_000);
    }
    await it.js(WATCH);

    for (const way of ['PORTRAIT', 'LANDSCAPE']) {
      const name = way.toLowerCase();
      await blur();
      await it.turn(way);
      await sleep(1_500);
      const before = await place();
      await places();
      await tap(COMPOSER);
      if (!attached) await keyboardUp('s');
      const opening = (await places())
        .map((seen) => JSON.parse(seen))
        .filter((seen) => seen !== 'scrolled');
      check(
        opening.every((seen) => seen.title === before.title && seen.page[0] === 0),
        `${name}, opening the keyboard: the page does not move`,
        opening.slice(0, 6)
      );
      await still(`${name}, empty composer`);
      await paste('\none\ntwo\nthree ');
      await sleep(500);
      await still(`${name}, several lines`);
      await paste(`${'\nand one more'.repeat(40)} `);
      await sleep(700);
      await still(`${name}, the largest height`);
      await empty();
      await press('ArrowUp');
      await eventually(
        () =>
          it.js(`return document.body.innerText.includes('Editing Message') ||
        document.querySelectorAll('[contenteditable="true"]').length > 1`),
        {
          ...PATIENCE,
          what: 'the message being edited',
        }
      );
      await sleep(800);
      // Where the message is edited is for the app to say; there the focus has to stay.
      const edited = await it.js(
        `const field = document.activeElement;
         if (!field?.isContentEditable) return false;
         window.__tapped(field);
         return true;`
      );
      if (!edited) await giveUp('the edit has no focus', await focus());
      await still(`${name}, editing`);
      await press('Escape');
      await blur();
      const after = await place();
      check(
        after.title === before.title && after.page[3] === before.page[3],
        `${name}: without the keyboard all is as before`,
        { before, after }
      );

      await it.click(`[data-thread-id="${asked}"] button`);
      await it.waitFor('[data-testid="thread-header"]', 'the thread');
      await sleep(800);
      await tap(COMPOSER);
      await still(`${name}, thread`);
      await empty();
      await blur();
      await openHarbor();

      await it.click('button[aria-label="Add a room"]');
      await it.clickText('button, [role="menuitem"]', 'Join with an address');
      await it.waitFor('[role="dialog"] input, form input[name="addressInput"]', 'the dialog');
      await sleep(600);
      await tap('[role="dialog"] input, form input[name="addressInput"]');
      if (!attached) await keyboardUp('s');
      const field = await place();
      check(
        field.fieldTop >= 0 && field.fieldBottom <= field.shown + 0.5,
        `${name}, a dialog's field: it is seen before anything is typed`,
        field
      );
      await still(`${name}, a dialog's field`);
      await blur();
      await press('Escape');
      await it.js(`document.querySelector('[role="dialog"] button[aria-label="Close"]')?.click()`);
      await sleep(600);
    }

    // WebKit says nothing of the bar once the device is turned: what the
    // keyboard took of the window before is what it takes.
    await openHarbor();
    await tap(COMPOSER);
    if (!attached) await keyboardUp('s');
    const taken = async () =>
      it.js(
        `const style = document.documentElement.style;
         const of = (name) => parseFloat(style.getPropertyValue(name)) || 0;
         const field = document.activeElement.getBoundingClientRect();
         return { bar: of('--bar-cover'), keyboard: of('--keyboard-cover'),
           below: document.documentElement.clientHeight - field.bottom };`
      );
    // An iPad may show no bar at all.
    const { bar, keyboard } = await taken();
    const covers = bar + keyboard > 0;
    for (const way of ['PORTRAIT', 'LANDSCAPE']) {
      await it.turn(way);
      await sleep(2_500);
      const now = await taken();
      check(
        now.bar + now.keyboard > 0 === covers && now.below >= now.bar + now.keyboard - 1,
        `turned ${way.toLowerCase()} with the keyboard open: the message box is above it`,
        now
      );
      const takes = await typeKeys('sea').then(
        () => true,
        (error) => scrub(error.message)
      );
      check(takes === true, `turned ${way.toLowerCase()}, it takes what is typed`, takes);
      await shot(`turned-${way.toLowerCase()}`);
    }
  } catch (error) {
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    await it.end().catch(() => undefined);
  }
  assert.deepEqual(failures, []);
};

try {
  await run();
} catch (error) {
  console.error(scrub(String(error?.stack ?? error)));
  process.exit(1);
}
console.log(`ios-typing (${attached ? 'attached' : 'on-screen'} keyboard): ok`);
