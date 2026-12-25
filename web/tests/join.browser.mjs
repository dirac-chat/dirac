// Drives the ways into a room in the real app against a real homeserver:
// creating rooms, spaces and direct chats, joining by address, and invites;
// and the way out when the account is kicked or banned.
// Like the `app` suite it needs a homeserver and accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, keepLinkPreviewsOff } from './support/homeserver.mjs';
import { holdRequests, matrixProxy } from './support/matrixProxy.mjs';
import { pickByAddress } from './support/invitePeople.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };
// The card of one room, by its name: lists and dialogs can show other rooms'
// cards, each with its own Join and View buttons.
const card = (scope, name) => {
  const page = typeof scope.page === 'function' ? scope.page() : scope;
  return scope
    .getByTestId('room-card')
    .filter({ has: page.getByRole('heading', { name, exact: true }) });
};

const errors = [];
const consoleLines = [];
const summaries = new Map();
const featuredRooms = [];
const summaryRequests = [];
// While set, no sync is answered: a homeserver whose sync takes its time.
let heldSyncs;
const proxy = await matrixProxy(
  homeserver,
  (method, url) => {
    const match = url.pathname.match(
      /^\/_matrix\/client\/(?:v1\/room_summary\/([^/]+)|unstable\/im\.nheko\.summary\/(?:summary\/([^/]+)|rooms\/([^/]+)\/summary))$/
    );
    if (!url.pathname.includes('summary') || method !== 'GET') return undefined;
    if (!match) {
      summaryRequests.push('unmatched summary path');
      return undefined;
    }
    const route = match.findIndex((id, index) => index > 0 && id !== undefined);
    const fixture = summaries.get(decodeURIComponent(match[route]));
    summaryRequests.push({ route, fixture: fixture?.body.name });
    if (!fixture) return undefined;
    fixture.requests.push({ route, via: url.searchParams.getAll('via') });
    if (route < fixture.firstSupportedRoute) {
      return { status: 404, body: { errcode: 'M_UNRECOGNIZED', error: 'Unknown endpoint' } };
    }
    if (fixture.denied) {
      return { status: 403, body: { errcode: 'M_FORBIDDEN', error: 'Preview denied' } };
    }
    return { body: fixture.body };
  },
  async (_method, url) => {
    if (url.pathname.endsWith('/sync')) await heldSyncs?.pending;
  }
);

const mockSummary = (address, roomId, name, topic, firstSupportedRoute, denied = false) => {
  const requests = [];
  summaries.set(address, {
    firstSupportedRoute,
    denied,
    requests,
    body: { room_id: roomId, name, topic, num_joined_members: 1, join_rule: 'public' },
  });
  return requests;
};

/** Makes a room or space while the sync is slow, and opens it once the sync brings it. */
const createWithSlowSync = async (page, create, opened) => {
  const asked = summaryRequests.length;
  heldSyncs = holdRequests();
  try {
    await create();
    // The form waits for it for a while (15 s), then opens it: it is on its
    // way, not a room to join.
    await page.getByTestId('created-room-awaited').waitFor(PATIENCE);
    assert.equal(await page.getByTestId('room-card').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Join', exact: true }).count(), 0);
  } finally {
    heldSyncs.release();
    heldSyncs = undefined;
  }
  await opened.waitFor(PATIENCE);
  assert.equal(await page.getByTestId('created-room-awaited').count(), 0);
  assert.equal(summaryRequests.length, asked, 'nothing asks what the created room is');
};

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const title = page.getByTestId('room-title');
  const row = (roomId) => page.locator(`[data-room-id="${roomId}"]`);

  const featured = await friend.createRoom({ name: 'Featured harbor', preset: 'public_chat' });
  const denied = await friend.createRoom({ name: 'Restricted preview', preset: 'private_chat' });
  const featuredRoutes = mockSummary(featured, featured, 'Featured harbor', 'Sail from here', 2);
  const deniedRoutes = mockSummary(denied, denied, 'Restricted preview', 'Private topic', 2, true);
  featuredRooms.push(featured, denied);

  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  // An account without rooms is offered to make one. The new room opens and
  // is listed.
  await page.getByText('No rooms or direct chats here yet', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Create a room' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Workshop');
  await createWithSlowSync(
    page,
    () => page.getByRole('button', { name: 'Create room', exact: true }).click(),
    title.getByText('Workshop', { exact: true })
  );
  await page.locator('[data-room-id]').getByText('Workshop', { exact: true }).waitFor(PATIENCE);

  // A public room is joined by its address: the address shows what the room
  // is before anything is joined.
  const openHouse = await friend.createRoom({
    name: 'Open house',
    topic: 'Come in',
    preset: 'public_chat',
  });
  await friend.send(openHouse, 'welcome');
  const previewRoutes = mockSummary(openHouse, openHouse, 'Open house', 'Legacy preview topic', 3);
  const via = [friend.server, 'another.example'];
  const viaQuery = new URLSearchParams(via.map((server) => ['via', server])).toString();
  // Rooms' "+" in Home creates a room or joins one by its address.
  await page.getByRole('button', { name: 'Add a room' }).click();
  await page.getByRole('button', { name: 'Join with an address' }).click();
  await page
    .locator('input[name="addressInput"]')
    .fill(`https://matrix.to/#/${openHouse}?${viaQuery}`);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await card(page, 'Open house').getByText('Legacy preview topic').waitFor(PATIENCE);
  assert.deepEqual(
    previewRoutes,
    [1, 2, 3].map((route) => ({ route, via }))
  );
  await card(page, 'Open house').getByRole('button', { name: 'Join', exact: true }).click();
  await title.getByText('Open house', { exact: true }).waitFor(PATIENCE);
  await page.getByTestId('timeline').getByText('welcome').waitFor(PATIENCE);
  await row(openHouse).waitFor(PATIENCE);

  // An invite from someone the account shares a room with is counted on
  // Home's Invites row and stands first; accepting it opens the room.
  const invitation = await friend.createRoom({ name: 'Planning', preset: 'private_chat' });
  await friend.invite(invitation, me.userId);
  // One from a stranger stands under a heading of its own, and can be declined.
  const cold = await stranger.createRoom({ name: 'Cold call', preset: 'private_chat' });
  await stranger.invite(cold, me.userId);

  // Home's Invites row counts them.
  const invitesRow = page.getByTestId('home-invites');
  await eventually(async () => (await invitesRow.innerText()).includes('2'), {
    timeout: 60_000,
  });
  await invitesRow.click();
  const known = page.getByRole('region', { name: 'From people you know' });
  const unknown = page.getByRole('region', { name: 'From people you share no room with' });
  await known.getByText('Planning', { exact: true }).waitFor(PATIENCE);
  await unknown.getByText('Cold call', { exact: true }).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Accept: Planning', exact: true }).click();
  await title.getByText('Planning', { exact: true }).waitFor(PATIENCE);

  await invitesRow.click();
  await page.getByRole('button', { name: 'Decline: Cold call', exact: true }).click();
  await page.getByText('Cold call', { exact: true }).waitFor({ state: 'detached', ...PATIENCE });

  // A direct chat is started with an address from People's "+" in Home (the
  // old Direct address leads there). It opens in Home, and is recorded as a
  // direct chat for the account's other devices.
  await page.goto(`${base}/#/direct/`);
  await page.waitForURL(/#\/home\/$/, PATIENCE);
  await page.getByRole('button', { name: 'New chat' }).click();
  await pickByAddress(page.getByRole('combobox', { name: 'Find someone' }), friend.userId);
  await page.getByRole('button', { name: 'Start chat' }).click();
  await page.waitForURL(/#\/home\/!/, PATIENCE);
  await page.getByTestId('timeline').waitFor(PATIENCE);
  const direct = await eventually(async () => {
    const content = await me.getAccountData('m.direct').catch(() => undefined);
    return content?.[friend.userId]?.[0];
  });
  await row(direct).waitFor(PATIENCE);

  // A space is made from the sidebar and opens with its own list.
  await page.getByTestId('create-tab').click();
  await page.getByText('Create Space', { exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Guild');
  await createWithSlowSync(
    page,
    () => page.getByRole('button', { name: 'Create space', exact: true }).click(),
    page.getByText('Guild', { exact: true }).first()
  );
  assert.match(page.url(), /#\/!/);

  // A space opens on Browse Rooms, which lists what the space holds, joined
  // or not. A room is joined from its row there and opens inside the space.
  const harbor = await friend.createRoom({
    name: 'Harbor',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  const docks = await friend.createRoom({
    name: 'Docks',
    topic: 'Ships come and go',
    preset: 'public_chat',
  });
  await friend.send(docks, 'ahoy');
  await friend.setState(harbor, 'm.space.child', docks, { via: [friend.server] });
  await me.join(harbor);
  await page.locator(`button[data-id="${harbor}"]`).click(PATIENCE);
  await page.waitForURL(/lobby/, PATIENCE);
  const dock = page.getByTestId('browse-rooms').locator(`[data-row="${docks}"]`);
  await dock.getByText('Ships come and go').waitFor(PATIENCE);
  await dock.getByRole('button', { name: 'Join: Docks', exact: true }).click();
  await dock.getByRole('button', { name: 'Docks', exact: true }).click(PATIENCE);
  await title.getByText('Docks', { exact: true }).waitFor(PATIENCE);
  await page.getByTestId('timeline').getByText('ahoy').waitFor(PATIENCE);
  await row(docks).waitFor(PATIENCE);

  // The directory of the account's homeserver lists its public rooms. One
  // is found by a search, joined from its card, and opened. A homeserver set
  // up to keep its directory closed does not list the room; the page is then
  // only checked to open.
  const marker = `square-${Date.now()}`;
  const square = await friend.createRoom({
    name: `Town ${marker}`,
    topic: 'Everyone welcome',
    preset: 'public_chat',
    visibility: 'public',
  });
  await friend.send(square, 'come on in');
  const listed =
    (await friend.get(`/directory/list/room/${encodeURIComponent(square)}`)).visibility ===
    'public';
  // Explore Rooms is in the rail's add menu, and opens the own server.
  await page.getByTestId('create-tab').click();
  await page.getByTestId('explore-tab').click();
  await page.waitForURL(/#\/explore\//, PATIENCE);
  const explore = page.getByTestId('explore-rooms');
  const listedRoom = (roomId) => explore.locator(`[data-row="${roomId}"]`);
  // An empty directory has no number.
  await explore
    .getByText(/^[\d,]+ (room|space)|^No public rooms$/)
    .first()
    .waitFor(PATIENCE);
  assert.equal(featuredRoutes.length, 0, 'the suggestions are not asked about');
  const search = page.locator('input[name="searchInput"]');
  await search.fill(marker);
  await page.keyboard.press('Enter');
  if (listed) {
    // The room can be on screen before the search narrows the directory.
    await explore.locator('[data-count]').getByText('1 found').waitFor(PATIENCE);
    const town = listedRoom(square);
    await town.getByText('Everyone welcome').waitFor(PATIENCE);
    await town.getByRole('button', { name: `Join: Town ${marker}`, exact: true }).click();
    await town.getByText('Joined', { exact: true }).waitFor(PATIENCE);
    await town.getByRole('button', { name: `Town ${marker}`, exact: true }).click();
    await title.getByText(`Town ${marker}`, { exact: true }).waitFor(PATIENCE);
    await page.getByTestId('timeline').getByText('come on in').waitFor(PATIENCE);
  } else {
    await explore.getByText('No rooms found', { exact: true }).waitFor(PATIENCE);
  }

  // The suggestions: the first room finds the address of summaries this
  // homeserver knows, the next one goes there at once.
  await page.getByTestId('home-explore-rooms').click();
  await page.getByRole('tab', { name: 'Suggested by Dirac', exact: true }).click();
  await listedRoom(featured).getByText('Sail from here').waitFor(PATIENCE);
  await eventually(() => deniedRoutes.length > 0, PATIENCE);
  assert.deepEqual(
    featuredRoutes,
    [1, 2].map((route) => ({ route, via: [] }))
  );
  assert.deepEqual(deniedRoutes, [{ route: 2, via: [] }]);
  await listedRoom(denied).getByRole('button').waitFor(PATIENCE);
  assert.equal(await page.getByText('Private topic', { exact: true }).count(), 0);

  // A room open on screen that the account is kicked from closes into its
  // card at once and leaves the list, as when the sync says so, also on a
  // homeserver whose sync never does (Continuwuity): the room's own check
  // comes only half a minute after it opened, so nothing but the
  // homeserver's word can close it this soon. So does one it is banned
  // from, whose card then says why joining fails, in the homeserver's words.
  // (A private room's card shows its ID only: its summary is not shown to
  // someone outside it, as in v1.9.3.)
  const closes = async (roomId, name, remove) => {
    await page.goto(`${base}/#/home/`);
    await row(roomId).click(PATIENCE);
    await title.getByText(name, { exact: true }).waitFor(PATIENCE);
    await page.getByTestId('timeline').waitFor(PATIENCE);
    const removedAt = Date.now();
    await remove();
    const soon = { timeout: 8_000 };
    await page
      .getByTestId('room-card')
      .getByRole('button', { name: 'Join', exact: true })
      .waitFor(soon);
    await page.getByTestId('timeline').waitFor({ state: 'detached', ...soon });
    await row(roomId).waitFor({ state: 'detached', ...soon });
    return Date.now() - removedAt;
  };
  const kicked = await closes(invitation, 'Planning', () =>
    friend.post(`/rooms/${encodeURIComponent(invitation)}/kick`, {
      user_id: me.userId,
      reason: 'planning is over',
    })
  );
  const banned = await closes(openHouse, 'Open house', () =>
    friend.post(`/rooms/${encodeURIComponent(openHouse)}/ban`, {
      user_id: me.userId,
      reason: 'house rules',
    })
  );
  const house = page.getByTestId('room-card');
  await house.getByRole('button', { name: 'Join', exact: true }).click();
  await house.getByRole('button', { name: 'View Error', exact: true }).click(PATIENCE);
  const refusal = page.getByText('Join Error', { exact: true }).locator('xpath=..');
  await refusal.waitFor(PATIENCE);
  assert.match(await refusal.innerText(), /ban/i);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  assert.deepEqual(errors, []);
  return { explore: listed ? true : 'directory closed', removedClosesInMs: { kicked, banned } };
};

try {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [proxy.url],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
        featuredCommunities: { rooms: featuredRooms, spaces: [] },
      },
    })
  );
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  let outcome;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    outcome = await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['SUMMARY REQUESTS', JSON.stringify(summaryRequests)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      create: true,
      join: true,
      legacyPreviews: true,
      invites: true,
      direct: true,
      lobby: true,
      ...outcome,
    })
  );
  await context.close();
} finally {
  await browser.close();
  proxy.close();
}
