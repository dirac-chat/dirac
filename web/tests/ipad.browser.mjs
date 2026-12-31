// The app on an iPad: the desktop's layout used with a finger, an attached
// keyboard and a trackpad, all three at once (Playwright's WebKit, told to be
// an iPad by `support/ipad.mjs`). It needs what the `app` suite needs, and two
// accounts. `IPAD_ONLY` names the parts to run, by comma (touch, keyboard,
// trackpad, sheets, edges); each signs in by itself, so they can run side by
// side.
// `ROOM_TEST_SCREENSHOT` names a directory for captures.
//
// - touch: a tap opens a room without a keyboard; a held finger opens the menu
//   of a message, a reaction, a room, a space, an account and a name, selects
//   nothing and presses nothing when let go; a swipe opens and presses nothing;
//   what only a mouse shows by hovering has a way by touch; nothing looks
//   hovered after a tap;
// - keyboard: Enter sends, Shift+Enter breaks the line, and the other way
//   round with "ENTER for Newline"; suggestions, Escape, the up arrow, Cmd+K;
//   typing finds the composer; the shortcuts are named with Cmd;
// - trackpad: what hovers and what a right click opens is as on a desktop,
//   beside the pointer; text can be dragged over; a touch ends the hovering;
// - sheets: a sheet stands in the middle of a wide window, no wider than its
//   rows can be read across, on the bottom edge and clear of the home bar; it
//   spans a narrow window, and the emoji board any; a tap beside it closes it;
// - edges: no control under the clock, the window's buttons or the home bar,
//   in full screen, upright and in a narrow window; the composer stays in view
//   over the on-screen keyboard; the emoji board has its height after a turn.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  png,
} from './support/homeserver.mjs';
import {
  IPAD_AGENT,
  LANDSCAPE,
  PORTRAIT,
  answerTrackpadStyles,
  attachTrackpad,
  beAnIPad,
  controlsAtEdges,
  finger as fingerOn,
  setSafeArea,
} from './support/ipad.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'webkit';
const captures = process.env.ROOM_TEST_SCREENSHOT;
if (captures) mkdirSync(captures, { recursive: true });
const PATIENCE = { timeout: 60_000 };
const SOON = { timeout: 8_000 };

const failures = [];
const check = (ok, what, seen) => {
  console.log(
    `${ok ? 'ok ' : 'NOT'} ${what}${ok || seen === undefined ? '' : ` ${JSON.stringify(seen)}`}`
  );
  if (!ok) failures.push(what);
};
/** Whether `locator` shows within a few seconds. */
const shows = (locator) =>
  locator
    .first()
    .waitFor(SOON)
    .then(() => true)
    .catch(() => false);

const seed = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const harbor = await me.createRoom({ name: 'Harbor', preset: 'public_chat' });
  const quay = await me.createRoom({ name: 'Quay', preset: 'public_chat' });
  const space = await me.createRoom({ name: 'Coast', creation_content: { type: 'm.space' } });
  await me.setState(space, 'm.space.child', quay, { via: [me.server] });
  const dunes = await me.createRoom({ name: 'Dunes', creation_content: { type: 'm.space' } });
  await me.setAccountData('in.cinny.spaces', { sidebar: [space, dunes] });
  await friend.join(harbor);
  await friend.join(quay);
  const depot = await me.createRoom({ name: 'Depot', preset: 'public_chat' });
  await friend.send(harbor, 'The tide turns at noon');
  const picture = await friend.upload(png(320, [40, 120, 170]), 'image/png');
  await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sea.png',
    url: picture,
    info: { w: 320, h: 320, mimetype: 'image/png' },
  });
  const liked = await me.send(harbor, 'Boats are in');
  await friend.sendEvent(harbor, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: liked, key: '👍' },
  });
  await friend.send(harbor, 'Bring the long rope');
  return { me, friend, harbor, quay, depot, space, dunes };
};

const errors = [];
const browser = await launchBackendBrowser(browserName);

/** An iPad with the app open in Harbor's list. */
const signIn = async (world, viewport = LANDSCAPE) => {
  const context = await browser.newContext({ viewport, hasTouch: true, userAgent: IPAD_AGENT });
  await beAnIPad(context);
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await keepLinkPreviewsOff(page);
  await goOnUnverified(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user, PATIENCE);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${world.harbor}"]`).first().waitFor(PATIENCE);
  await page
    .getByTestId('verify-later')
    .click({ timeout: 15_000 })
    .catch(() => undefined);
  return { context, page };
};

const shot = async (page, name) => {
  if (captures) await page.screenshot({ path: `${captures}/${name}.png` });
};
const roomRow = (page, id) => page.locator(`[data-room-id="${id}"]`).first();
const message = (page, text) => page.locator('[data-message-id]').filter({ hasText: text }).last();
const composerOf = (page) => page.locator('[data-editable-name="RoomInput"]');
const drawer = (page) => page.locator('[data-vaul-drawer]');
const openHarbor = async (page, world) => {
  await roomRow(page, world.harbor).locator('a').first().click();
  await message(page, 'Bring the long rope').waitFor(PATIENCE);
};
/** Empties the composer (this WebKit's own "select all" is Control+A). */
const empty = async (page) => {
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
};
const selection = (page) => page.evaluate(() => window.getSelection()?.toString() ?? '');
/** Closes an open sheet by a tap above it. */
const closeDrawer = async (page) => {
  await page.touchscreen.tap(400, 60);
  await drawer(page)
    .first()
    .waitFor({ state: 'detached', ...SOON });
  await page.waitForTimeout(300);
};

const touch = async (world) => {
  const { context, page } = await signIn(world);
  const finger = fingerOn(page);
  await finger.tap(roomRow(page, world.harbor));
  await message(page, 'Bring the long rope').waitFor(PATIENCE);
  await page.waitForTimeout(800);
  check(
    await page.evaluate(
      () => !document.activeElement?.matches('input, textarea, [contenteditable]')
    ),
    'a room opened by a tap asks for no keyboard'
  );
  await shot(page, 'touch-room');

  await finger.hold(message(page, 'Bring the long rope').getByText('Bring the long rope'));
  check(
    await shows(drawer(page).getByText('Reply', { exact: true })),
    'a held message opens its menu'
  );
  check(await shows(drawer(page).getByText('Select Text')), 'its text can be selected from there');
  check((await selection(page)) === '', 'the hold selects no text', await selection(page));
  await shot(page, 'touch-message-menu');
  const quick = drawer(page).locator('button').first();
  // While the sheet moves, the last digit can be off.
  const { height } = (await quick.boundingBox()) ?? { height: 0 };
  check(Math.round(height) >= 32, 'quick reactions are there to tap', height);
  await finger.tap(quick);
  await eventually(
    async () =>
      (await message(page, 'Bring the long rope').locator('[data-reaction-key]').count()) > 0
  );
  check(true, 'a quick reaction by touch');
  await drawer(page)
    .first()
    .waitFor({ state: 'detached', ...SOON })
    .catch(() => undefined);

  await finger.hold(message(page, 'Bring the long rope').getByText('Bring the long rope'));
  await finger.tap(drawer(page).getByText('Select Text'));
  const viewer = page.getByText('Bring the long rope').last();
  await page.waitForTimeout(600);
  check(
    await viewer.evaluate((element) => {
      const style = getComputedStyle(element);
      return (style.webkitUserSelect || style.userSelect) !== 'none';
    }),
    'the text opened for selecting can be selected'
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  await finger.hold(message(page, 'Boats are in').locator('[data-reaction-key]').first());
  check(
    await shows(page.getByText('Reacted with').or(drawer(page))),
    'a held reaction shows who gave it'
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  const before = page.url();
  const other = roomRow(page, world.depot);
  await finger.hold(other.locator('a').first());
  check(await shows(drawer(page).getByText('Mark as Read')), 'a held room opens its menu');
  check(page.url() === before, 'and is not opened by letting go', page.url());
  check((await selection(page)) === '', 'and selects nothing');
  await shot(page, 'touch-room-menu');
  await closeDrawer(page);

  await finger.swipe(other.locator('a').first(), -60);
  check(
    (await drawer(page).count()) === 0 && page.url() === before,
    'a swipe over the rooms opens and presses nothing'
  );

  await finger.hold(page.locator(`button[data-id="${world.space}"]`).first());
  check(await shows(drawer(page).getByText('Space Settings')), 'a held space opens its menu');
  await closeDrawer(page);
  const spaces = () =>
    page
      .locator('[data-testid="account-group"] button[data-id]')
      .evaluateAll((tiles) => tiles.map((tile) => /** @type {HTMLElement} */ (tile).dataset.id));
  const [from, to] = await Promise.all(
    [world.dunes, world.space].map((id) =>
      page.locator(`button[data-id="${id}"]`).first().boundingBox()
    )
  );
  const x = from.x + from.width / 2;
  await finger.down(x, from.y + from.height / 2);
  await page.waitForTimeout(600);
  await finger.move(x, from.y - 5);
  await finger.move(x, to.y + 3);
  await page.waitForTimeout(200);
  await shot(page, 'touch-rail-drag');
  await finger.up(x, to.y + 3);
  await page.waitForTimeout(500);
  check(
    (await spaces())[0] === world.dunes,
    'a held space is dragged above another',
    await spaces()
  );
  check((await drawer(page).count()) === 0, 'and the drop opens no menu');

  await finger.hold(page.getByTestId('home-tab').first());
  check(await shows(drawer(page)), 'the held picture of the account opens its menu');
  await closeDrawer(page);

  await finger.hold(message(page, 'The tide turns at noon').locator('button[data-user-id]').last());
  check(
    await shows(page.getByText('Message', { exact: true }).or(drawer(page))),
    'a held name opens the profile'
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  await finger.tap(page.getByTestId('members-drawer').locator('button[data-user-id]').last());
  check(
    await shows(drawer(page).getByText('Message', { exact: true })),
    'a tapped member opens the profile'
  );
  await shot(page, 'touch-member');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  await finger.tap(
    message(page, 'sea.png').or(page.locator('[data-message-id] img[alt="sea.png"]')).first()
  );
  await page.waitForTimeout(800);
  await shot(page, 'touch-picture');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  // A tap leaves WebKit's `:hover` on what was tapped.
  const toggle = page.getByRole('button', { name: 'Rooms', exact: true }).first();
  if (await toggle.count()) await finger.tap(toggle);
  await finger.tap(page.getByTestId('home-tab').first());
  await page.waitForTimeout(500);
  const left = await page.evaluate(() => {
    const tile = document.querySelector('[data-testid="home-tab"]');
    return { hover: tile?.matches(':hover'), moved: tile && getComputedStyle(tile).transform };
  });
  check(left.moved === 'none', 'a tapped tile does not stay moved as if hovered', left);

  // How far up and down a finger still meets each small control. A name in a
  // message is text, and the mark on the account's picture belongs to it.
  const small = await page.evaluate(() =>
    [...document.querySelectorAll('button, a, [role="button"]')].flatMap((element) => {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.bottom < 0 || box.top > window.innerHeight) return [];
      if (
        element.matches('[data-user-id], [data-testid="recovery-tab"] *, [data-testid^="recovery"]')
      )
        return [];
      const x = box.x + box.width / 2;
      let reach = 0;
      for (let y = box.top - 12; y < box.bottom + 12; y += 1) {
        if (element.contains(document.elementFromPoint(x, y))) reach += 1;
      }
      if (reach === 0 || reach >= 28) return [];
      const label = element.getAttribute('aria-label') ?? element.textContent?.slice(0, 24);
      return [`${label} ${Math.round(box.width)}x${Math.round(box.height)}, reached over ${reach}`];
    })
  );
  check(small.length === 0, 'every control is large enough for a finger', [...new Set(small)]);
  await context.close();
};

const keyboard = async (world) => {
  const { context, page } = await signIn(world);
  await openHarbor(page, world);
  const composer = composerOf(page);
  check(
    /⌘/.test(await page.getByTestId('find-room-bar').innerText()) ||
      (await page.getByTestId('find-room-bar').getAttribute('aria-keyshortcuts')) === 'Meta+K',
    'the shortcuts are named with Cmd'
  );

  await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.blur());
  await page.keyboard.type('hello');
  check(
    (await composer.innerText()).trim() === 'hello',
    'typing finds the composer',
    await composer.innerText()
  );
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('world');
  check(
    /hello\n+world/.test(await composer.innerText()),
    'Shift+Enter breaks the line',
    await composer.innerText()
  );
  await page.keyboard.press('Enter');
  check(await shows(message(page, 'world')), 'Enter sends');
  await eventually(
    async () =>
      (await composer.innerText()).trim() === '' ||
      (await composer.innerText()).includes('Send a message')
  );

  await page.keyboard.type('@');
  await page.keyboard.type(accounts[1].user.slice(0, 4));
  const suggestions = page.locator('[data-autocomplete-menu]');
  check(await shows(suggestions.locator('button')), 'suggestions open');
  await page.keyboard.press('Escape');
  await suggestions.waitFor({ state: 'detached', ...SOON });
  check((await composer.innerText()).includes('@'), 'Escape closes them and keeps the text');
  await empty(page);

  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(500);
  check(
    (await composer.innerText()).includes('hello'),
    'the up arrow edits the newest message',
    await composer.innerText()
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check(!(await composer.innerText()).includes('hello'), 'Escape ends the edit');

  await page.keyboard.press('Meta+K');
  const find = page
    .locator('input[placeholder="Search"]')
    .or(page.getByRole('dialog').locator('input'));
  check(await shows(find), 'Cmd+K finds a room');
  await shot(page, 'keyboard-find');
  await page.keyboard.type('Quay');
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  check(
    await page
      .waitForFunction(
        (id) => decodeURIComponent(window.location.href).includes(id),
        world.quay,
        SOON
      )
      .then(() => true)
      .catch(() => false),
    'Enter opens the room found'
  );

  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
    localStorage.setItem('settings', JSON.stringify({ ...settings, enterForNewline: true }));
  });
  await page.reload();
  await composer.waitFor(PATIENCE);
  await composer.click();
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('two');
  check(
    /one\n+two/.test(await composer.innerText()),
    'with "ENTER for Newline" Enter breaks the line',
    await composer.innerText()
  );
  await page.keyboard.press('Meta+Enter');
  check(await shows(message(page, 'two')), 'and Cmd+Enter sends');
  await context.close();
};

const trackpad = async (world) => {
  const { context, page } = await signIn(world);
  await attachTrackpad(page);
  await openHarbor(page, world);
  const answered = await answerTrackpadStyles(page);
  assert.ok(answered > 0, 'no style asks for a pointer beside the finger');
  const finger = fingerOn(page);
  const text = message(page, 'Bring the long rope').getByText('Bring the long rope');
  const other = roomRow(page, world.depot);
  const plain = await other.evaluate((row) => getComputedStyle(row).backgroundColor);
  await other.hover();
  const hovered = await other.evaluate((row) => getComputedStyle(row).backgroundColor);
  check(hovered !== plain, 'a room under the pointer is marked', { plain, hovered });
  check(await shows(other.getByRole('button', { name: 'Room options' })), 'and shows its options');

  await text.hover();
  const options = message(page, 'Bring the long rope').getByRole('button', {
    name: 'Message options',
  });
  check(
    (await options.isVisible().catch(() => false)) || (await shows(options)),
    'a message under the pointer shows its toolbar'
  );
  await shot(page, 'trackpad-toolbar');

  const at = await text.boundingBox();
  await text.click({ button: 'right' });
  const reply = page.getByRole('button', { name: 'Reply', exact: true }).last();
  check(await shows(page.getByText('Copy Text')), 'a right click opens the message menu');
  const menuAt = await page.getByText('Copy Text').boundingBox();
  check((await drawer(page).count()) === 0, 'beside the pointer, not as a sheet');
  check(!!menuAt && Math.abs(menuAt.x - (at.x + at.width / 2)) < 320, 'where the click was', {
    menuAt,
    at,
  });
  void reply;
  await shot(page, 'trackpad-message-menu');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await other.click({ button: 'right' });
  check(await shows(page.getByText('Mark as Read')), 'a right click opens the room menu');
  check((await drawer(page).count()) === 0, 'that one too beside the pointer');
  await shot(page, 'trackpad-room-menu');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.locator(`button[data-id="${world.space}"]`).first().click({ button: 'right' });
  check(await shows(page.getByText('Space Settings')), 'a right click opens the space menu');
  check((await drawer(page).count()) === 0, 'and that one');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  await page.mouse.move(at.x + 2, at.y + at.height / 2);
  await page.mouse.down();
  await page.mouse.move(at.x + at.width - 2, at.y + at.height / 2, { steps: 6 });
  await page.mouse.up();
  check(
    /long rope/.test(await selection(page)),
    'the pointer selects text in a message',
    await selection(page)
  );
  await page.evaluate(() => window.getSelection()?.removeAllRanges());

  await text.hover();
  await finger.tap(message(page, 'The tide turns at noon').getByText('The tide turns at noon'));
  await page.waitForTimeout(400);
  check(
    await page.evaluate(() =>
      [...document.querySelectorAll('[aria-label="Message options"]')].every(
        (button) => getComputedStyle(button).visibility === 'hidden'
      )
    ),
    'a touch ends the hovering'
  );
  await finger.hold(text);
  check(
    await shows(drawer(page).getByText('Reply', { exact: true })),
    'a held message still opens the sheet'
  );
  await context.close();
};

const sheets = async (world) => {
  const { context, page } = await signIn(world);
  await openHarbor(page, world);
  const finger = fingerOn(page);
  const rope = () => message(page, 'Bring the long rope').getByText('Bring the long rope');
  const home = 20;
  const open = async (name, opener) => {
    await opener();
    await drawer(page).last().waitFor(SOON);
    // Slid in, however long it takes here.
    let top;
    await eventually(async () => {
      const before = top;
      await page.waitForTimeout(250);
      top = (await drawer(page).last().boundingBox())?.y;
      return top !== undefined && top === before;
    });
    const seen = await drawer(page)
      .last()
      .evaluate((sheet) => {
        const box = sheet.getBoundingClientRect();
        const style = getComputedStyle(sheet);
        // The last control, once the sheet is scrolled to its end.
        for (const element of sheet.querySelectorAll('*')) element.scrollTop = 99_999;
        const ends = [...sheet.querySelectorAll('button, input, a')].map(
          (control) => control.getBoundingClientRect().bottom
        );
        return {
          left: Math.round(box.left),
          right: Math.round(window.innerWidth - box.right),
          width: Math.round(box.width),
          under: Math.round(window.innerHeight - box.bottom),
          clear: Math.round(window.innerHeight - Math.max(0, ...ends)),
          round: parseFloat(style.borderTopLeftRadius) > 0 && style.borderTopLeftRadius,
          even: style.borderTopLeftRadius === style.borderTopRightRadius,
        };
      });
    await shot(page, `sheets-${name}`);
    return seen;
  };
  for (const [size, viewport, width] of /** @type {const} */ ([
    ['landscape', LANDSCAPE, 640],
    ['portrait', PORTRAIT, 640],
    ['narrow', { width: 507, height: 900 }, 507],
  ])) {
    await page.setViewportSize(viewport);
    await setSafeArea(page, { top: 32, bottom: home });
    await page.waitForTimeout(700);
    // In a narrow window the room has the window to itself.
    const seen = await open(`${size}-message`, () => finger.hold(rope()));
    check(seen.width === width, `${size}: the message's sheet is ${width} px wide`, seen);
    check(Math.abs(seen.left - seen.right) <= 1, `${size}: in the middle`, seen);
    check(seen.under === 0 && seen.round && seen.even, `${size}: on the bottom edge, round`, seen);
    check(seen.clear >= home, `${size}: its last entry is clear of the home bar`, seen);
    if (size !== 'narrow') {
      // Beside the sheet, at its own height.
      await page.touchscreen.tap(60, viewport.height - 200);
      check(
        await drawer(page)
          .first()
          .waitFor({ state: 'detached', ...SOON })
          .then(() => true)
          .catch(() => false),
        `${size}: a tap beside it closes it`
      );
      await page.waitForTimeout(300);
      const profile = await open(`${size}-profile`, () =>
        finger.hold(message(page, 'The tide turns at noon').locator('button[data-user-id]').last())
      );
      check(profile.width === 640, `${size}: a profile is no wider`, profile);
      await page.keyboard.press('Escape');
      await drawer(page)
        .first()
        .waitFor({ state: 'detached', ...SOON });
      await page.waitForTimeout(300);
      const board = await open(`${size}-emoji`, async () => {
        await finger.hold(rope());
        await finger.tap(drawer(page).getByText('Add Reaction'));
        await page.getByPlaceholder('Search or type a reaction').waitFor(SOON);
      });
      check(board.width === viewport.width, `${size}: the emoji board fills the width`, board);
    }
    await page.keyboard.press('Escape');
    await drawer(page)
      .first()
      .waitFor({ state: 'detached', ...SOON });
    await page.waitForTimeout(300);
  }
  await context.close();
};

const edges = async (world) => {
  const { context, page } = await signIn(world);
  await openHarbor(page, world);
  const insets = { top: 32, bottom: 20 };
  for (const [name, viewport] of Object.entries({
    landscape: LANDSCAPE,
    portrait: PORTRAIT,
    half: { width: 683, height: 1032 },
    narrow: { width: 507, height: 900 },
    third: { width: 375, height: 812 },
  })) {
    await page.setViewportSize(viewport);
    await setSafeArea(page, insets);
    await page.waitForTimeout(700);
    const under = await controlsAtEdges(page, insets);
    check(under.length === 0, `${name}: no control under the system's edges`, under);
    const box = await composerOf(page).boundingBox();
    check(
      !!box && box.y + box.height <= viewport.height - insets.bottom,
      `${name}: the composer is in view`,
      box
    );
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `${name}: nothing reaches past the side`
    );
    for (const scheme of /** @type {const} */ (['light', 'dark'])) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.locator(`html.${scheme}-theme`).waitFor(SOON);
      await shot(page, `edges-${name}-${scheme}`);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // The keyboard on the screen: the app's window gives it its place.
  await page.setViewportSize(PORTRAIT);
  await setSafeArea(page, { top: 32, bottom: 0 });
  await composerOf(page).click();
  await page.keyboard.type('over the keyboard');
  await page.setViewportSize({ width: PORTRAIT.width, height: PORTRAIT.height - 400 });
  await page.waitForTimeout(500);
  const over = await composerOf(page).boundingBox();
  check(
    !!over && over.y + over.height <= PORTRAIT.height - 400,
    'the composer stands over the keyboard',
    over
  );
  check(
    await composerOf(page).evaluate((element) => element.contains(document.activeElement)),
    'and keeps the focus'
  );
  await shot(page, 'edges-keyboard');
  await page.setViewportSize(PORTRAIT);
  await empty(page);
  await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.blur());

  // Turned, with no keyboard: the emoji board takes the height one would.
  await page.setViewportSize(LANDSCAPE);
  await page.waitForTimeout(500);
  await page
    .getByRole('button', { name: 'Emojis' })
    .or(page.getByRole('button', { name: 'Emoji' }))
    .last()
    .click();
  await page.waitForTimeout(1_000);
  const board = await page.evaluate(() => {
    const search = document.querySelector('[placeholder*="Search"][class]');
    const composer = document.querySelector('[data-testid="room-composer"]');
    return { composer: composer?.getBoundingClientRect().height, search: !!search };
  });
  check((board.composer ?? 0) > 260, 'the emoji board has its height after a turn', board);
  await shot(page, 'edges-emoji');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  check(
    await page.evaluate(() => {
      const composer = document.querySelector('[data-testid="room-composer"]');
      return (composer?.getBoundingClientRect().height ?? 999) < 160;
    }),
    'Escape on an attached keyboard closes it'
  );
  await context.close();
};

const parts = { touch, keyboard, trackpad, sheets, edges };
const only = process.env.IPAD_ONLY?.split(',').filter(Boolean) ?? Object.keys(parts);
let failed = false;
try {
  const world = await seed();
  for (const name of only) {
    console.log(`--- ${name}`);
    await parts[name](world);
  }
  assert.deepEqual(errors, [], 'page errors');
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await browser.close();
}
if (failures.length) console.log(`FAILED: ${failures.length}\n${failures.join('\n')}`);
else if (!failed) console.log(`ipad (${only.join(', ')}): passed`);
process.exit(failed || failures.length ? 1 : 0);
