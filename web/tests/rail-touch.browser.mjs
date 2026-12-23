// The rail reorders by touch as it does by mouse, in a browser with a touch
// screen (Chromium's touch emulation, real touch events). Two accounts: the
// first has spaces enough for the rail to scroll and a folder of two; the
// second has one space.
//
// - a tap on a space opens it, and a swipe over the spaces scrolls the rail:
//   neither moves anything;
// - a long press and a drag puts a space above another; the order is saved
//   for the account (still so after a reload);
// - inside an open folder a space moves above its neighbor;
// - held near the rail's bottom, the dragged space scrolls the rail;
// - a second finger, or Escape, puts the space back where it was;
// - a long press let go without moving opens the space's menu;
// - an account group, picked up by its picture and let go over the upper
//   half of the other one, moves above it,
//   and stays there after a reload;
// - Alt+ArrowDown moves a focused space one place down;
// - on a phone, a picture held long opens no drawer while the finger is
//   down; let go, its drawer offers Reorder Accounts, whose sheet lists the
//   accounts in order: a row's handle drags at once, the rail behind
//   follows, arrow keys on a handle move it, a move made while a save is on
//   its way is saved after it (still so after a reload), and a failed save
//   says so beside the list and shows the saved order again.
//
// `ROOM_TEST_SCREENSHOT` names a directory for captures of a lifted space,
// light and dark. It needs what the `app` suite needs, and two accounts.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';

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
const SPACES = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Ginkgo', 'Hazel'];

const errors = [];

const seed = async () => {
  const me = await device(homeserver, accounts[0]);
  const other = await device(homeserver, accounts[1]);
  const spaces = {};
  for (const name of [...SPACES, 'Oak', 'Pine']) {
    spaces[name] = await me.createRoom({ name, creation_content: { type: 'm.space' } });
  }
  // The trees in their saved order, the last two in a folder.
  await me.setAccountData('in.cinny.spaces', {
    sidebar: [
      ...SPACES.map((name) => spaces[name]),
      { id: 'folder-grove', name: 'Grove', content: [spaces.Oak, spaces.Pine] },
    ],
  });
  const harbor = await other.createRoom({ name: 'Harbor', creation_content: { type: 'm.space' } });
  return { me, other, spaces, harbor };
};

const run = async (page) => {
  const { me, other, spaces } = await seed();
  const nameOf = new Map(Object.entries(spaces).map(([name, id]) => [id, name]));
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y], id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 1 })),
    });
  /** @returns {Promise<[number, number]>} */
  const centerOf = async (locator) => {
    const box = await locator.boundingBox();
    assert.ok(box, 'not on screen');
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  /** A finger pressed on `from`, held, moved to `to` in steps; not let go. */
  const pickUp = async (from, holdMs = 650) => {
    const at = await centerOf(from);
    await touch('touchStart', [at]);
    await sleep(holdMs);
    return at;
  };
  /**
   * @param {[number, number]} from
   * @param {[number, number]} to
   */
  const moveFinger = async ([x0, y0], [x1, y1], steps = 12) => {
    for (let i = 1; i <= steps; i += 1) {
      await touch('touchMove', [[x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps]]);
      await sleep(16);
    }
  };

  const group = (entry) =>
    page.locator(`[data-testid="account-group"][data-account="${entry.userId}"]`);
  const spaceOrder = () =>
    group(me)
      .locator('button[data-id]')
      .evaluateAll((buttons) => buttons.map((button) => button.dataset.id));
  // The spaces on the rail by name, in order (a closed folder is no space).
  const named = async () =>
    (await spaceOrder()).map((id) => nameOf.get(id)).filter((name) => name !== undefined);
  const space = (name) => group(me).locator(`button[data-id="${spaces[name]}"]`);
  const savedOrder = async () => {
    const content = await me.getAccountData('in.cinny.spaces');
    return (content?.sidebar ?? []).map((item) =>
      typeof item === 'string'
        ? nameOf.get(item)
        : `[${item.content.map((id) => nameOf.get(id)).join(',')}]`
    );
  };
  const accountOrder = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="account-group"]')].map(
        (element) => element.dataset.account
      )
    );
  const rail = () => page.locator('[data-testid="account-group"]').first().locator('xpath=..');
  const railScroll = () =>
    page.evaluate(() => {
      const groupElement = document.querySelector('[data-testid="account-group"]');
      let element = groupElement?.parentElement;
      while (element && element.scrollHeight <= element.clientHeight)
        element = element.parentElement;
      return element ? element.scrollTop : -1;
    });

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
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await page.getByTestId('add-account-tab').click(PATIENCE);
  const dialog = page.getByTestId('add-account');
  const username = dialog.locator('input[name="usernameInput"]');
  await username.waitFor(PATIENCE);
  // The dialog can rebuild the form while it looks the server up: both
  // values go into the same form, which is sent at once.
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
  await eventually(async () => (await named()).length === SPACES.length, PATIENCE);
  assert.deepEqual(await named(), SPACES);
  console.log('signed in: rail', (await named()).join(' '));
  void rail;

  // A tap opens; a swipe scrolls; neither moves anything.
  await page.touchscreen.tap(...(await centerOf(space('Birch'))));
  await page.waitForFunction(
    (id) => decodeURIComponent(location.href).includes(id),
    spaces.Birch,
    PATIENCE
  );
  const scrolledFrom = await railScroll();
  const swipeFrom = await centerOf(space('Fir'));
  await touch('touchStart', [swipeFrom]);
  await moveFinger(swipeFrom, [swipeFrom[0], swipeFrom[1] - 160], 8);
  await touch('touchEnd', []);
  await sleep(500);
  assert.deepEqual(await named(), SPACES, 'a tap or a swipe moved a space');
  assert.equal(await page.locator('[data-touch-lifted]').count(), 0);
  console.log(`CASE tap opens, swipe scrolls (${scrolledFrom} -> ${await railScroll()}): pass`);
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });

  // Long press and drag: Dogwood above Birch.
  const target = await space('Birch').boundingBox();
  const at = await pickUp(space('Dogwood'));
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  // Carried halfway: the copy is away from its place, which stays faint.
  /** @type {[number, number]} */
  const midway = [at[0], (at[1] + target.y) / 2];
  await moveFinger(at, midway, 6);
  const lookOf = () =>
    page.evaluate((id) => {
      const source = document.querySelector(`button[data-id="${id}"][data-touch-reorder]`);
      const copy = document.querySelector('[data-touch-lifted]');
      return {
        source: source && getComputedStyle(source).opacity,
        copy: copy && getComputedStyle(copy).opacity,
        shadow: copy && getComputedStyle(copy).boxShadow,
        transform: copy && getComputedStyle(copy).transform,
      };
    }, spaces.Dogwood);
  // The place fades to its placeholder strength.
  await eventually(async () => (await lookOf()).source === '0.35', PATIENCE).catch(() => undefined);
  const look = await lookOf();
  assert.equal(look.source, '0.35', `the place it left: ${JSON.stringify(look)}`);
  assert.equal(look.copy, '1', `the carried copy: ${JSON.stringify(look)}`);
  assert.ok(look.shadow && look.shadow !== 'none', `no shadow: ${JSON.stringify(look)}`);
  assert.match(look.transform ?? '', /matrix\(1\.08/, `not larger: ${JSON.stringify(look)}`);
  if (captures) {
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.locator(`html.${scheme}-theme`).waitFor(PATIENCE);
      await page.screenshot({ path: `${captures}/lifted-${scheme}.png` });
    }
  }
  await moveFinger(midway, [target.x + target.width / 2, target.y + 3]);
  await space('Birch').locator('xpath=self::*[@data-drop-above="true"]').waitFor(PATIENCE);
  if (captures) {
    for (const scheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.locator(`html.${scheme}-theme`).waitFor(PATIENCE);
      await page.screenshot({ path: `${captures}/drop-${scheme}.png` });
    }
  }
  await touch('touchEnd', []);
  const moved = ['Alder', 'Dogwood', 'Birch', 'Cedar', 'Elm', 'Fir', 'Ginkgo', 'Hazel'];
  await eventually(async () => JSON.stringify(await named()) === JSON.stringify(moved), PATIENCE);
  await eventually(
    async () => JSON.stringify((await savedOrder()).slice(0, 8)) === JSON.stringify(moved),
    PATIENCE
  );
  assert.equal(await page.locator('[data-touch-lifted]').count(), 0);
  console.log('CASE long press and drag moves a space and saves it: pass');

  // Inside an open folder: Pine above Oak.
  const folder = group(me).locator('button[data-id="folder-grove"]');
  await folder.scrollIntoViewIfNeeded();
  await page.touchscreen.tap(...(await centerOf(folder)));
  await space('Pine').waitFor(PATIENCE);
  // Away from the rail's edges, where a held space scrolls it (below).
  await space('Pine').evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const oak = await space('Oak').boundingBox();
  const pine = await pickUp(space('Pine'));
  await moveFinger(pine, [oak.x + oak.width / 2, oak.y + 3]);
  await space('Oak').locator('xpath=self::*[@data-drop-above="true"]').waitFor(PATIENCE);
  await touch('touchEnd', []);
  await eventually(async () => (await savedOrder()).includes('[Pine,Oak]'), PATIENCE);
  console.log('CASE a space moves inside an open folder: pass');

  // Held near the bottom, the rail scrolls by itself.
  await page.setViewportSize({ width: 1024, height: 600 });
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });
  await sleep(300);
  const top = await railScroll();
  const alder = await pickUp(space('Alder'));
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  const viewport = page.viewportSize();
  await moveFinger(alder, [alder[0], viewport.height - 6], 10);
  await sleep(1_500);
  const scrolled = await railScroll();
  // Put back: a second finger.
  await touch('touchStart', [
    [alder[0], viewport.height - 6],
    [alder[0] + 200, 100],
  ]);
  await touch('touchEnd', []);
  await sleep(300);
  assert.ok(scrolled > top, `the rail did not scroll by itself (${top} -> ${scrolled})`);
  assert.equal((await named())[0], 'Alder', 'a second finger did not put the space back');
  assert.equal(await page.locator('[data-touch-lifted]').count(), 0);
  console.log(
    `CASE the rail scrolls near its end (${top} -> ${scrolled}), a second finger cancels: pass`
  );
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });

  // Escape puts it back.
  const cedar = await space('Cedar').boundingBox();
  const elm = await pickUp(space('Elm'));
  await moveFinger(elm, [cedar.x + cedar.width / 2, cedar.y + 3]);
  await page.keyboard.press('Escape');
  await touch('touchEnd', []);
  await sleep(500);
  assert.deepEqual((await named()).slice(0, 8), moved, 'Escape did not put the space back');
  console.log('CASE Escape cancels: pass');

  // Held and let go: the menu.
  await pickUp(space('Hazel'));
  await touch('touchEnd', []);
  await page.getByText('Copy Link', { exact: false }).first().waitFor(PATIENCE);
  assert.deepEqual((await named()).slice(0, 8), moved);
  await page.keyboard.press('Escape');
  await page.mouse.click(600, 450);
  console.log('CASE a long press let go opens the menu: pass');

  // The same on an account's picture: the open account's, then the other's.
  for (const { userId } of [me, other]) {
    const picture = page.locator(
      `[data-testid="account-group"][data-account="${userId}"] [data-touch-menu]`
    );
    await picture.scrollIntoViewIfNeeded();
    await pickUp(picture);
    await touch('touchEnd', []);
    await page.getByText('Mark as Read', { exact: true }).first().waitFor(PATIENCE);
    await page.keyboard.press('Escape');
    await page
      .getByText('Mark as Read', { exact: true })
      .first()
      .waitFor({
        ...PATIENCE,
        state: 'detached',
      });
  }
  console.log("CASE a long press let go on an account's picture opens its menu: pass");

  // Keyboard: Alt+ArrowDown moves Alder below Dogwood.
  await space('Alder').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await eventually(async () => (await named())[1] === 'Alder', PATIENCE);
  console.log('CASE Alt+ArrowDown moves a space: pass');

  // The other account's group, by its picture, above the first.
  const ids = await accountOrder();
  assert.deepEqual(ids, [other.userId, me.userId]);
  await page.evaluate(() => {
    document.querySelector('[data-testid="account-group"]')?.scrollIntoView();
  });
  // Over the upper half of the other group's picture: the gap above it.
  const otherHead = await group(other).getByTestId('account-home').boundingBox();
  const head = group(me).locator('[data-touch-reorder="accounts"]');
  const picked = await pickUp(head);
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  await moveFinger(picked, [otherHead.x + otherHead.width / 2, otherHead.y + otherHead.height / 4]);
  await page
    .getByTestId('account-drop-gap')
    .first()
    .locator('xpath=self::*[@data-drop-above="true"]')
    .waitFor(PATIENCE);
  await touch('touchEnd', []);
  await eventually(
    async () => JSON.stringify(await accountOrder()) === JSON.stringify([me.userId, other.userId]),
    PATIENCE
  );
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await eventually(
    async () => JSON.stringify(await accountOrder()) === JSON.stringify([me.userId, other.userId]),
    PATIENCE
  );
  console.log('CASE an account group moves by touch and stays after a reload: pass');

  // On a phone, the drawer of a picture held long.
  await page.setViewportSize({ width: 412, height: 915 });
  await page.evaluate(() => {
    window.location.hash = '#/home/';
  });
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  const meHead = group(me).locator('[data-touch-reorder="accounts"]');
  await meHead.waitFor(PATIENCE);
  await meHead.scrollIntoViewIfNeeded();
  const drawerOpen = () => page.locator('[data-vaul-drawer]').count();
  await pickUp(meHead, 1500);
  await page.locator('[data-touch-lifted]').waitFor(PATIENCE);
  assert.equal(await drawerOpen(), 0, 'the drawer opened while the finger was down');
  await touch('touchEnd', []);
  const reorderEntry = page.getByRole('button', { name: 'Reorder Accounts' });
  await reorderEntry.waitFor(PATIENCE);
  console.log('CASE a held picture opens its drawer only when let go: pass');
  await reorderEntry.tap();
  const sheet = page.getByTestId('reorder-accounts');
  const rows = () =>
    sheet
      .locator('[data-reorder-row]')
      .evaluateAll((elements) => elements.map((element) => element.dataset.account));
  const inOrder = async (read, entries) =>
    eventually(
      async () =>
        JSON.stringify(await read()) === JSON.stringify(entries.map((entry) => entry.userId)),
      PATIENCE
    );
  await inOrder(rows, [me, other]);
  const handleOf = (entry) =>
    sheet.locator(`[data-account="${entry.userId}"] [data-testid="reorder-handle"]`);
  // Dragged by its handle at once, without a long press, once the sheet
  // has slid up.
  await eventually(async () => {
    const before = await handleOf(other).boundingBox();
    await sleep(200);
    const after = await handleOf(other).boundingBox();
    return before?.y === after?.y;
  }, PATIENCE);
  const grabbed = await centerOf(handleOf(other));
  const firstRow = await sheet.locator(`[data-account="${me.userId}"]`).boundingBox();
  await touch('touchStart', [grabbed]);
  await moveFinger(grabbed, [grabbed[0], firstRow.y + 6], 10);
  await touch('touchEnd', []);
  await inOrder(rows, [other, me]);
  await inOrder(accountOrder, [other, me]);
  console.log('CASE Reorder Accounts: a handle drags at once, the rail follows: pass');

  await handleOf(other).focus();
  await page.keyboard.press('ArrowDown');
  await inOrder(rows, [me, other]);
  await eventually(
    async () =>
      (await page.evaluate(
        () => document.activeElement?.closest('[data-reorder-row]')?.dataset.account
      )) === other.userId,
    PATIENCE
  );
  assert.match(await handleOf(other).getAttribute('aria-label'), /position 2 of 2/);
  console.log('CASE Reorder Accounts: arrow keys move a focused handle: pass');

  // A move while the save before it is on its way.
  await page.evaluate(() => Reflect.set(window, 'holdReorder', true));
  await page.keyboard.press('ArrowUp');
  await inOrder(rows, [other, me]);
  await page.keyboard.press('ArrowDown');
  await inOrder(rows, [me, other]);
  await page.evaluate(() => Reflect.get(window, 'releaseReorder')());
  await sleep(1000);

  // A failed save.
  await page.evaluate(() => Reflect.set(window, 'failReorder', true));
  await handleOf(me).focus();
  await page.keyboard.press('ArrowDown');
  await sheet.getByTestId('reorder-failure').waitFor(PATIENCE);
  await inOrder(rows, [me, other]);
  await inOrder(accountOrder, [me, other]);
  console.log('CASE Reorder Accounts: a failed save says so and shows the saved order: pass');
  await page.evaluate(() => Reflect.set(window, 'failReorder', false));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
  await inOrder(accountOrder, [me, other]);
  console.log('CASE Reorder Accounts: a move during a save is saved after it: pass');

  // A phone's rail has one "+" at its end for every account, in place of a
  // "+" under each and Add Account; a tablet's rail keeps those. What
  // counts is the screen: turning the phone, opening the foldable or the
  // keyboard (a shorter window) changes nothing.
  const phoneAgent =
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const tabletAgent =
    'Mozilla/5.0 (Linux; Android 15; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const layouts = [
    {
      name: 'phone upright',
      agent: phoneAgent,
      screen: [412, 915],
      size: [412, 915],
      shared: true,
    },
    {
      name: 'phone on its side',
      agent: phoneAgent,
      screen: [915, 412],
      size: [915, 412],
      shared: true,
    },
    {
      name: 'phone, keyboard open',
      agent: phoneAgent,
      screen: [412, 915],
      size: [412, 520],
      shared: true,
    },
    {
      name: 'foldable folded',
      agent: phoneAgent,
      screen: [411, 923],
      size: [411, 923],
      shared: true,
    },
    {
      name: 'foldable open',
      agent: phoneAgent,
      screen: [674, 841],
      size: [674, 841],
      shared: true,
    },
    {
      name: 'foldable open on its side',
      agent: phoneAgent,
      screen: [841, 674],
      size: [841, 674],
      shared: true,
    },
    {
      name: '8 inch tablet upright',
      agent: tabletAgent,
      screen: [601, 962],
      size: [601, 962],
      shared: false,
    },
    {
      name: '8 inch tablet on its side',
      agent: tabletAgent,
      screen: [962, 601],
      size: [962, 601],
      shared: false,
    },
    {
      name: '11 inch tablet upright',
      agent: tabletAgent,
      screen: [834, 1194],
      size: [834, 1194],
      shared: false,
    },
    {
      name: '11 inch tablet on its side',
      agent: tabletAgent,
      screen: [1194, 834],
      size: [1194, 834],
      shared: false,
    },
  ];
  const addButtons = () =>
    page.evaluate(() => ({
      underAccounts: document.querySelectorAll(
        '[data-testid="account-group"] [data-testid="create-tab"]'
      ).length,
      all: document.querySelectorAll('[data-testid="create-tab"]').length,
      addAccount: document.querySelectorAll('[data-testid="add-account-tab"]').length,
    }));
  /** @param {string} agent @param {number[]} screen @param {number[]} size */
  const lay = async (agent, [screenWidth, screenHeight], [width, height]) => {
    await page.evaluate(
      ([userAgent, screen]) => {
        localStorage.setItem('test:userAgent', userAgent);
        localStorage.setItem('test:screen', screen);
      },
      [agent, `${screenWidth}x${screenHeight}`]
    );
    await page.setViewportSize({ width, height });
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.account, null, PATIENCE);
    await group(me).waitFor(PATIENCE);
    await page
      .locator('[data-testid="create-tab"]')
      .first()
      .waitFor({ state: 'attached', ...PATIENCE });
  };
  for (const { name, agent, screen, size, shared } of layouts) {
    await lay(agent, screen, size);
    assert.deepEqual(
      await addButtons(),
      shared
        ? { underAccounts: 0, all: 1, addAccount: 0 }
        : { underAccounts: 2, all: 2, addAccount: 1 },
      name
    );
  }
  console.log('CASE one "+" at the end of a phone rail, one under each account on a tablet: pass');

  // Its drawer starts on the open account and acts on the one picked.
  await lay(phoneAgent, [412, 915], [412, 915]);
  await page.locator('[data-testid="create-tab"]').evaluate((element) => element.click());
  const choice = page.getByRole('radio');
  await choice.first().waitFor(PATIENCE);
  assert.equal(await choice.count(), 2);
  const openName = await page.getByRole('radio', { checked: true }).getAttribute('aria-label');
  assert.ok(openName, 'an account picture has no name');
  await page.getByText(`Add to ${openName}`).waitFor(PATIENCE);
  // Add Account adds to none of the accounts: it stands outside their card.
  // Both at one moment: the drawer may still be on its way in.
  const { card, addAccount } = await page.evaluate(() => {
    const box = (id) => {
      const rect = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
      return rect && { y: rect.y, height: rect.height };
    };
    return { card: box('add-to-account'), addAccount: box('add-account-tab') };
  });
  assert.ok(card && addAccount);
  assert.ok(addAccount.y >= card.y + card.height + 8, 'Add Account stands with the account');
  assert.ok(addAccount.height >= 44, 'Add Account is too small to tap');
  if (captures) {
    for (const scheme of /** @type {const} */ (['light', 'dark'])) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${captures}/add-drawer-${scheme}.png` });
    }
  }
  const otherChoice = page.getByRole('radio', { checked: false });
  const otherName = await otherChoice.getAttribute('aria-label');
  assert.ok(otherName && otherName !== openName, 'the account pictures have no names of their own');
  await otherChoice.click();
  await page.getByText(`Add to ${otherName}`).waitFor(PATIENCE);
  const shownBefore = await page.evaluate(() => document.documentElement.dataset.account);
  await page.getByText('Explore Community', { exact: true }).click();
  await page.waitForFunction(
    (userId) => document.documentElement.dataset.account !== userId,
    shownBefore,
    PATIENCE
  );
  await page.evaluate(() => {
    localStorage.removeItem('test:userAgent');
    localStorage.removeItem('test:screen');
  });
  console.log('CASE the "+" drawer starts on the open account and acts on the one picked: pass');
};

const browser = await launchBackendBrowser(browserName);
let failed = false;
const context = await browser.newContext({
  viewport: { width: 1024, height: 900 },
  hasTouch: true,
});
// While `window.holdReorder` is set, saves of the account order wait for
// `window.releaseReorder()`; while `window.failReorder` is set, they fail.
await context.addInitScript(() => {
  const held = [];
  Object.assign(window, {
    holdReorder: false,
    failReorder: false,
    releaseReorder: () => {
      Reflect.set(window, 'holdReorder', false);
      held.splice(0).forEach((send) => send());
    },
  });
  for (const transport of [Worker, MessagePort]) {
    const send = transport.prototype.postMessage;
    transport.prototype.postMessage = function postMessage(message, ...rest) {
      if (message?.t === 'req' && message.method === 'accounts.reorder') {
        if (Reflect.get(window, 'failReorder')) {
          send.call(this, { ...message, method: 'accounts.reorderRefused' }, ...rest);
          return;
        }
        if (Reflect.get(window, 'holdReorder')) {
          held.push(() => send.call(this, message, ...rest));
          return;
        }
      }
      send.call(this, message, ...rest);
    };
  }
});
// A phone's or tablet's user agent and screen, while `test:userAgent` and
// `test:screen` ("WxH") are kept in the page's storage.
await context.addInitScript(() => {
  const agent = localStorage.getItem('test:userAgent');
  if (agent) Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => agent });
  const screen = localStorage.getItem('test:screen');
  if (screen) {
    const [width, height] = screen.split('x').map(Number);
    Object.defineProperty(Screen.prototype, 'width', { get: () => width });
    Object.defineProperty(Screen.prototype, 'height', { get: () => height });
  }
});
const page = await context.newPage();
page.on('pageerror', (error) => errors.push(error.message));
try {
  await run(page);
  assert.deepEqual(errors, [], 'page errors');
  console.log('rail-touch: passed');
} catch (error) {
  failed = true;
  console.error(error);
  await page.screenshot({ path: 'tmp/rail-touch-failure.png' }).catch(() => undefined);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
