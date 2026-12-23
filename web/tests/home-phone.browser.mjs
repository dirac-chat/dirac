// Home on a phone (390 px unless told otherwise), against a real homeserver: its sections, the
// notifications and invites opened from it and Back from each, a room and a
// direct chat opened from it and Back to the list, and the old Direct and
// Inbox addresses opened cold, which lead into Home and leave no entry that
// Back would return to. It needs what the `app` suite needs; see the README.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, keepLinkPreviewsOff } from './support/homeserver.mjs';

// The phone's width and theme also come from `tmp/home-phone.<PORT>.json`
// or else `tmp/home-phone.json` (in `web/`), for runners that pass no
// environment of their own: { "width", "scheme" }.
const optionsFile = (name) =>
  readFile(new URL(`../tmp/${name}`, import.meta.url), 'utf8').then((text) => JSON.parse(text));
const options = await optionsFile(`home-phone.${process.env.PORT}.json`)
  .catch(() => optionsFile('home-phone.json'))
  .catch(() => ({}));
const width = Number(process.env.HOME_PHONE_WIDTH ?? options.width ?? 390);
const scheme = process.env.HOME_PHONE_SCHEME ?? options.scheme ?? 'light';
const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const PATIENCE = { timeout: 60_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const errors = [];

/**
 * Whether an element is what the user sees at its place: inside the screen
 * and not covered, as the list is while a page has slid over it.
 */
const onScreen = (locator) =>
  locator.first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.left < -1 || rect.right > window.innerWidth + 1) return false;
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!top && (element === top || element.contains(top));
  });
const eventuallyOnScreen = async (locator, expected = true) => {
  const until = Date.now() + PATIENCE.timeout;
  // eslint-disable-next-line no-restricted-syntax
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const now = (await locator.count()) > 0 && (await onScreen(locator));
    if (now === expected) return;
    assert.ok(Date.now() < until, `${locator} on screen: ${now}, expected ${expected}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
};

try {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const lounge = await me.createRoom({ name: 'Phone Lounge', preset: 'public_chat' });
  await friend.join(lounge);
  await friend.send(lounge, 'Lounge on the phone');
  const chat = await me.createRoom({
    name: 'Phone Chat',
    preset: 'trusted_private_chat',
    is_direct: true,
    invite: [friend.userId],
  });
  await friend.join(chat);
  const direct = (await me.getAccountData('m.direct').catch(() => null)) ?? {};
  await me.setAccountData('m.direct', {
    ...direct,
    [friend.userId]: [...(direct[friend.userId] ?? []), chat],
  });
  await friend.send(chat, 'Chat on the phone');
  const invite = await friend.createRoom({ name: 'Phone Invite', preset: 'private_chat' });
  await friend.invite(invite, me.userId);

  const context = await browser.newContext({
    viewport: { width, height: 844 },
    hasTouch: true,
    colorScheme: scheme,
  });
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
  const watch = (page) => page.on('pageerror', (error) => errors.push(error.message));
  let page = await context.newPage();
  watch(page);
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const list = () => page.getByTestId('home-room-list');
  const row = (roomId) => list().locator(`[data-room-id="${roomId}"]`);
  const notificationsPage = () => page.getByRole('heading', { name: 'Notifications', exact: true });
  const invitesTitle = () => page.locator('header').getByText('Invites', { exact: true });
  const back = async (target) => {
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForURL(target, PATIENCE);
  };
  const home = /#\/home\/$/;

  // Home is the page: its sections and its rows, on the screen.
  await page.waitForURL(home, PATIENCE);
  await eventuallyOnScreen(row(lounge));
  await eventuallyOnScreen(row(chat));
  // eslint-disable-next-line no-restricted-syntax
  for (const section of ['People', 'Rooms']) {
    // eslint-disable-next-line no-await-in-loop
    await eventuallyOnScreen(list().getByRole('button', { name: section, exact: true }));
  }
  const notificationsRow = list().getByRole('link', { name: 'Notifications', exact: true });
  const invitesRow = list().getByRole('link', { name: /^Invites/ });
  await eventuallyOnScreen(notificationsRow);
  await eventuallyOnScreen(invitesRow);
  assert.match(await invitesRow.innerText(), /1/);

  // Notifications from Home; the header's arrow shows the list again, and
  // Back returns to Home.
  await notificationsRow.click();
  await page.waitForURL(/#\/home\/notifications\/$/, PATIENCE);
  await eventuallyOnScreen(notificationsPage());
  await eventuallyOnScreen(row(lounge), false);
  await page
    .locator('header')
    .filter({ hasText: 'Notifications' })
    .getByRole('button')
    .first()
    .click();
  await eventuallyOnScreen(row(lounge));
  await notificationsRow.click();
  await eventuallyOnScreen(notificationsPage());
  await back(home);
  await eventuallyOnScreen(row(lounge));
  await eventuallyOnScreen(notificationsPage(), false);

  // Invites from Home, with the invite; Back returns to Home.
  await invitesRow.click();
  await page.waitForURL(/#\/home\/invites\/$/, PATIENCE);
  await eventuallyOnScreen(invitesTitle());
  await eventuallyOnScreen(page.getByText('Phone Invite', { exact: true }));
  await back(home);
  await eventuallyOnScreen(row(lounge));
  await eventuallyOnScreen(invitesTitle(), false);

  // The rail's tools: Settings alone at its top, above the first account and
  // first in the focus order, and no buttons under the accounts. Find a room
  // is the bar over the list, with no shortcut shown on a phone.
  const settings = page.getByRole('button', { name: 'Settings', exact: true });
  await eventuallyOnScreen(settings);
  const railOrder = await page.evaluate(() => {
    const tools = document.querySelector('[data-testid="rail-tools"]');
    const gear = document.querySelector('[data-testid="account-tab"]');
    const homeTab = document.querySelector('[data-testid="home-tab"]');
    const rail = document.querySelector('[data-testid="rail-scroll"]');
    return {
      gearInTools: !!tools?.contains(gear),
      above: tools.getBoundingClientRect().bottom <= rail.getBoundingClientRect().top + 1,
      // eslint-disable-next-line no-bitwise
      gearFirst: !!(gear.compareDocumentPosition(homeTab) & Node.DOCUMENT_POSITION_FOLLOWING),
      old: document.querySelectorAll('[data-testid="search-tab"], [data-testid="find-rooms-tab"]')
        .length,
    };
  });
  assert.deepEqual(railOrder, { gearInTools: true, above: true, gearFirst: true, old: 0 });
  const findBar = page.getByTestId('find-room-bar');
  await eventuallyOnScreen(findBar);
  assert.equal(await findBar.getAttribute('aria-label'), null);
  assert.match(await findBar.innerText(), /^Find a room$/);
  assert.equal(await findBar.locator('kbd').isVisible(), false);
  await findBar.click();
  const finder = page.getByPlaceholder('Search in Room, DM, and Space names');
  await eventuallyOnScreen(finder);
  await back(home);
  await eventuallyOnScreen(finder, false);
  await eventuallyOnScreen(row(lounge));

  // Message Search follows Invites in Home's list; Back returns to Home.
  const entries = await list()
    .getByRole('link')
    .evaluateAll((links) => links.slice(0, 4).map((link) => link.innerText.split('\n')[0]));
  assert.deepEqual(entries, ['Notifications', 'Invites', 'Message Search', 'Explore Rooms']);
  await page.getByTestId('home-message-search').click();
  await page.waitForURL(/#\/home\/search\/$/, PATIENCE);
  await eventuallyOnScreen(page.locator('input[name="searchInput"]'));
  await back(home);
  await eventuallyOnScreen(row(lounge));

  // A room, then a direct chat, opened from Home; Back returns to the list.
  const timeline = () => page.getByTestId('timeline');
  // eslint-disable-next-line no-restricted-syntax
  for (const [roomId, text] of [
    [lounge, 'Lounge on the phone'],
    [chat, 'Chat on the phone'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await row(roomId).click();
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL(new RegExp(`#/home/${encodeURIComponent(roomId)}`), PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await eventuallyOnScreen(timeline().getByText(text));
    // eslint-disable-next-line no-await-in-loop
    await back(home);
    // eslint-disable-next-line no-await-in-loop
    await eventuallyOnScreen(row(roomId));
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await timeline().count(), 0);
  }

  // Old addresses opened cold, as a bookmark or a link from elsewhere: each
  // leads to its place in Home, and Back leaves the app instead of coming
  // back to the old address.
  const cold = [
    { address: '#/direct/', target: home, shown: () => row(lounge) },
    {
      address: `#/direct/${encodeURIComponent(chat)}/`,
      target: new RegExp(`#/home/${encodeURIComponent(chat)}/?$`),
      shown: () => timeline().getByText('Chat on the phone'),
    },
    { address: '#/inbox/', target: /#\/home\/notifications\/$/, shown: () => notificationsPage() },
    {
      address: '#/inbox/invites/',
      target: /#\/home\/invites\/$/,
      shown: () => page.getByText('Phone Invite', { exact: true }),
    },
  ];
  // eslint-disable-next-line no-restricted-syntax
  for (const { address, target, shown } of cold) {
    // eslint-disable-next-line no-await-in-loop
    await page.close();
    // eslint-disable-next-line no-await-in-loop
    page = await context.newPage();
    watch(page);
    // eslint-disable-next-line no-await-in-loop
    await page.goto('about:blank');
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${base}/${address}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL(target, PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await eventuallyOnScreen(shown());
    // eslint-disable-next-line no-await-in-loop
    await page.goBack({ waitUntil: 'commit' });
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL('about:blank', PATIENCE);
  }

  // The panel beside the rail, frame by frame: a page that opens covers the
  // list in one slide, Back or the header's arrow uncovers it in one, and a
  // fresh start on Home shows the list from its first frame, never the page
  // sliding off it. The layout never scrolls sideways.
  await page.close();
  await context.addInitScript(() => {
    const frames = [];
    /** @type {any} */ (window).__panelFrames = frames;
    const tick = () => {
      const layer = document.querySelector('[data-testid="client-content"]');
      if (layer?.parentElement) {
        const x = new DOMMatrixReadOnly(getComputedStyle(layer).transform).m41;
        const travel = layer.parentElement.clientWidth - 56;
        let at = 'moving';
        if (x <= 0.5) at = 'closed';
        else if (x >= travel - 1) at = 'open';
        if (frames[frames.length - 1] !== at) frames.push(at);
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  page = await context.newPage();
  watch(page);
  await page.goto('about:blank');
  await page.goto(`${base}/#/home/`);
  await eventuallyOnScreen(row(lounge));
  const panelMoves = async (label, action, settled) => {
    await page.evaluate(() => {
      const frames = /** @type {any} */ (window).__panelFrames;
      frames.splice(0, frames.length - 1);
    });
    await action();
    await settled();
    await page.waitForTimeout(600);
    const frames = await page.evaluate(() => [.../** @type {any} */ (window).__panelFrames]);
    return [label, frames.join(' > ')];
  };
  const moves = [];
  moves.push([
    'start',
    (await page.evaluate(() => [.../** @type {any} */ (window).__panelFrames])).join(' > '),
  ]);
  moves.push(
    await panelMoves(
      'room',
      () => row(lounge).click(),
      () => eventuallyOnScreen(timeline().getByText('Lounge on the phone'))
    )
  );
  // The room's header on a phone: the whole name, the call, the search and
  // the menu; the members, the pins and the mentions are in the menu.
  const title = page.getByTestId('room-title');
  assert.equal(await title.innerText(), 'Phone Lounge');
  assert.ok(
    await title.evaluate((element) => element.scrollWidth <= element.clientWidth),
    'the room name fits'
  );
  const header = page.locator('header').filter({ has: title });
  const drawers = page.locator('[data-vaul-drawer][data-state="open"]');
  const checkHandle = async (drawer) => {
    const handle = drawer.locator('[data-vaul-handle]');
    await handle.waitFor(PATIENCE);
    const geometry = await handle.evaluate((element) => {
      const bar = element.getBoundingClientRect();
      const sheet = element.closest('[data-vaul-drawer]').getBoundingClientRect();
      return {
        width: bar.width,
        centerOffset: Math.abs(bar.left + bar.width / 2 - (sheet.left + sheet.width / 2)),
      };
    });
    assert.ok(geometry.width > 0 && geometry.width <= 40, 'the drawer handle is short');
    assert.ok(geometry.centerOffset <= 1, 'the handle is centered in its sheet');
  };
  assert.equal(await header.getByRole('button', { name: 'Search in this room' }).count(), 1);
  assert.equal(await header.getByRole('button', { name: 'Members' }).count(), 0);
  assert.equal(await header.getByRole('button', { name: 'Pinned messages' }).count(), 0);
  await header.getByRole('button', { name: 'More options' }).click();
  await page.getByTestId('room-menu-pinned').waitFor(PATIENCE);
  await page.getByTestId('room-menu-mentions').waitFor(PATIENCE);
  await checkHandle(drawers.last());
  // Tauri's style policy blocks Vaul's runtime stylesheet in the Android app.
  // The handle must stay centered across the sheet even with uneven insets.
  await page.evaluate(() => {
    const vaulStyles = [...document.head.querySelectorAll('style')].find((style) =>
      style.textContent.includes('[data-vaul-handle]')
    );
    if (vaulStyles?.sheet) vaulStyles.sheet.disabled = true;
    document.documentElement.style.setProperty('--safe-area-left', '42px');
  });
  await page.setViewportSize({ width: 700, height: 390 });
  await checkHandle(drawers.last());
  await page.setViewportSize({ width, height: 844 });
  await page.evaluate(() => {
    const vaulStyles = [...document.head.querySelectorAll('style')].find((style) =>
      style.textContent.includes('[data-vaul-handle]')
    );
    if (vaulStyles?.sheet) vaulStyles.sheet.disabled = false;
    document.documentElement.style.removeProperty('--safe-area-left');
  });
  await page.getByTestId('room-menu-members').click();
  const memberCount = page.getByText(/^\d+ Members$/);
  await eventuallyOnScreen(memberCount);
  const members = page.getByTestId('members-drawer');
  await members.getByRole('button', { name: 'Joined', exact: true }).tap();
  await drawers.last().getByRole('button', { name: 'Invited', exact: true }).waitFor(PATIENCE);
  assert.equal(await drawers.count(), 1);
  await page.goBack({ waitUntil: 'commit' });
  await eventuallyOnScreen(memberCount);

  await members.locator(`[data-user-id="${friend.userId}"]`).tap();
  const profile = page.getByTestId('user-profile');
  await profile.getByRole('button', { name: '2 Mutual Rooms' }).waitFor(PATIENCE);
  const serverName = friend.server;
  const profileMenus = [
    ['User options', 'Block User'],
    ['Share', 'Copy User ID'],
    [serverName, 'Copy Server'],
    ['2 Mutual Rooms', 'Phone Chat'],
  ];
  // Each menu stacks above the profile, which opened over the full-screen member list.
  for (const [chip, action] of profileMenus) {
    const trigger = profile.getByRole('button', { name: chip, exact: true });
    await trigger.tap();
    const item = drawers.last().getByText(action, { exact: true });
    await item.waitFor(PATIENCE);
    assert.equal(await drawers.count(), 2);
    await page.goBack({ waitUntil: 'commit' });
    await item.waitFor({ state: 'detached', ...PATIENCE });
    await eventuallyOnScreen(trigger);
    assert.equal(await trigger.getAttribute('aria-pressed'), 'false');
  }
  const chipBounds = await profile.evaluate((element) => {
    const options = element.querySelector('button[aria-label="User options"]');
    return Array.from(options.parentElement.querySelectorAll(':scope > button'), (button) => {
      const { height } = button.getBoundingClientRect();
      const label = button.querySelector('p');
      return { height, fontSize: label && getComputedStyle(label).fontSize };
    });
  });
  assert.ok(chipBounds.length >= 5);
  assert.equal(new Set(chipBounds.map(({ height }) => height)).size, 1, 'profile chip heights');
  assert.equal(
    new Set(chipBounds.map(({ fontSize }) => fontSize).filter(Boolean)).size,
    1,
    'profile chip label sizes'
  );
  await checkHandle(drawers.last());
  await page.goBack({ waitUntil: 'commit' });
  await profile.waitFor({ state: 'detached', ...PATIENCE });
  await eventuallyOnScreen(memberCount);
  await page.goBack({ waitUntil: 'commit' });
  await eventuallyOnScreen(timeline().getByText('Lounge on the phone'));

  // A room chosen from the profile's menu consumes the temporary history
  // entries, so Back returns to the previous room.
  await header.getByRole('button', { name: 'More options' }).tap();
  await page.getByTestId('room-menu-members').tap();
  await members.locator(`[data-user-id="${friend.userId}"]`).tap();
  await profile.getByRole('button', { name: '2 Mutual Rooms' }).tap();
  await drawers.last().getByText('Phone Chat', { exact: true }).tap();
  await eventuallyOnScreen(timeline().getByText('Chat on the phone'));
  await page.goBack({ waitUntil: 'commit' });
  await eventuallyOnScreen(timeline().getByText('Lounge on the phone'));
  assert.equal(await drawers.count(), 0);

  await header.getByRole('button', { name: 'More options' }).click();
  await page.getByTestId('room-menu-pinned').click();
  await eventuallyOnScreen(page.getByText('Pinned Messages', { exact: true }).last());
  await page.goBack({ waitUntil: 'commit' });
  await eventuallyOnScreen(timeline().getByText('Lounge on the phone'));
  // A dialog picked in the room's menu takes the menu's place: no menu sheet
  // stays under it, and Back closes the dialog and stays in the room.
  await header.getByRole('button', { name: 'More options' }).click();
  await page.getByText('Jump to Time', { exact: true }).click();
  const openTimeline = page.getByRole('button', { name: 'Open Timeline' });
  await openTimeline.waitFor(PATIENCE);
  await page.getByText('Mark as Read', { exact: true }).waitFor({ state: 'detached', ...PATIENCE });
  await page.goBack({ waitUntil: 'commit' });
  await openTimeline.waitFor({ state: 'detached', ...PATIENCE });
  await eventuallyOnScreen(timeline().getByText('Lounge on the phone'));

  // The message actions and the emoji board keep the same handle.
  await timeline().getByText('Lounge on the phone').click({ button: 'right' });
  const addReaction = drawers.last().getByRole('button', { name: 'Add Reaction', exact: true });
  await addReaction.waitFor(PATIENCE);
  await checkHandle(drawers.last());
  await addReaction.tap();
  await drawers
    .last()
    .getByRole('button', { name: /emoji$/ })
    .first()
    .waitFor(PATIENCE);
  await checkHandle(drawers.last());
  await page.goBack({ waitUntil: 'commit' });
  await eventuallyOnScreen(timeline().getByText('Lounge on the phone'));
  moves.push(
    await panelMoves(
      'header arrow',
      () => header.getByRole('button', { name: 'Back', exact: true }).click(),
      () => eventuallyOnScreen(row(lounge))
    )
  );
  moves.push(
    await panelMoves(
      'room again',
      () => row(chat).click(),
      () => eventuallyOnScreen(timeline().getByText('Chat on the phone'))
    )
  );
  moves.push(
    await panelMoves(
      'back',
      () => back(home),
      () => eventuallyOnScreen(row(chat))
    )
  );
  moves.push(
    await panelMoves(
      'notifications',
      () => list().getByRole('link', { name: 'Notifications', exact: true }).click(),
      () => eventuallyOnScreen(notificationsPage())
    )
  );
  moves.push(
    await panelMoves(
      'back',
      () => back(home),
      () => eventuallyOnScreen(row(lounge))
    )
  );
  assert.deepEqual(moves, [
    ['start', 'open'],
    ['room', 'open > moving > closed'],
    ['header arrow', 'closed > moving > open'],
    ['room again', 'open > moving > closed'],
    ['back', 'closed > moving > open'],
    ['notifications', 'open > moving > closed'],
    ['back', 'closed > moving > open'],
  ]);
  assert.equal(
    await page.evaluate(
      () =>
        [
          ...document.querySelectorAll(
            '[data-testid="client-layout"], [data-testid="client-layout"] *'
          ),
        ].filter((element) => element.scrollLeft !== 0).length
    ),
    0,
    'nothing in the layout scrolled sideways'
  );
  // Every control a phone shows has a name a screen reader can say: nothing
  // hovers there, so a tooltip is no name.
  assert.deepEqual(
    await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="client-layout"] :is(button, a[href])')]
        .filter((element) => !element.closest('[inert]'))
        .filter((element) => element.getBoundingClientRect().width > 0)
        .filter(
          (element) =>
            !element.getAttribute('aria-label') &&
            !element.getAttribute('aria-labelledby') &&
            !element.textContent?.trim()
        )
        .map((element) => element.dataset.testid ?? element.outerHTML.slice(0, 80))
    ),
    []
  );

  // In the Android app, drawn edge to edge, the layers reach under the
  // system bars and pad themselves clear of them: the rail in its color.
  const edges = await page.evaluate(() => {
    const { body } = document;
    const { platform } = body.dataset;
    const root = document.documentElement.style;
    body.dataset.platform = 'android';
    root.setProperty('--android-inset-top', '24px');
    root.setProperty('--android-inset-bottom', '20px');
    const layout = document.querySelector('[data-testid="client-layout"]').getBoundingClientRect();
    const rail = getComputedStyle(document.querySelector('[data-testid="client-rail"]'));
    const app = getComputedStyle(document.getElementById('root'));
    const measured = {
      appTop: app.paddingTop,
      appBottom: app.paddingBottom,
      railTop: rail.paddingTop,
      railBottom: rail.paddingBottom,
      layoutTop: layout.top,
      layoutBottom: window.innerHeight - layout.bottom,
    };
    if (platform === undefined) delete body.dataset.platform;
    else body.dataset.platform = platform;
    root.removeProperty('--android-inset-top');
    root.removeProperty('--android-inset-bottom');
    return measured;
  });
  assert.deepEqual(edges, {
    appTop: '0px',
    appBottom: '0px',
    railTop: '24px',
    railBottom: '20px',
    layoutTop: 0,
    layoutBottom: 0,
  });

  // Create Room from the Rooms "+" on a phone: its menu is a drawer with a
  // history entry of its own, which is gone once the box opens. Back closes the
  // box over Home, and Back again leaves the app.
  await page.close();
  page = await context.newPage();
  watch(page);
  await page.goto('about:blank');
  await page.goto(`${base}/#/home/`);
  await eventuallyOnScreen(row(lounge));
  await list().getByRole('button', { name: 'Add a room' }).click();
  await page.getByRole('button', { name: 'Create Room' }).click();
  const box = page.getByRole('heading', { name: 'Create a room' }).first();
  await box.waitFor(PATIENCE);
  await page.goBack();
  await box.waitFor({ state: 'detached', ...PATIENCE });
  await eventuallyOnScreen(row(lounge));
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForURL('about:blank', PATIENCE);

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      sections: true,
      notifications: true,
      invites: true,
      rooms: true,
      cold: cold.length,
      panel: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
