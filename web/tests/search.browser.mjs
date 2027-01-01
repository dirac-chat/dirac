// Drives the message search in the real app against a real homeserver: the
// homeserver's search over rooms that are not encrypted, from the home list,
// from a space and across everything, and opening a result in its room. It
// needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { loadedResults, openRoomSearchPage, scrollResultsToEnd } from './support/searchResults.mjs';
import { device, eventually, keepLinkPreviewsOff, png } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
/** What was asked of the homeserver's pictures, and what came of it. */
const pictures = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // A room in the home list and one inside a space, both saying something
  // about a lantern, and an encrypted room that the homeserver cannot search.
  await me.setAccountData('m.direct', {});
  const harbor = await me.createRoom({ name: 'Harbor log', preset: 'public_chat' });
  await friend.join(harbor);
  await me.send(harbor, 'The ferry leaves at seven');
  const mine = await me.send(harbor, 'Bring the lantern to the ferry');
  await friend.send(harbor, 'The lantern is in the shed');
  const toDelete = await friend.send(harbor, 'Keelhaul the old line');
  // A thread there, whose reply was edited after it was sent.
  const tide = await friend.send(harbor, 'The tide turns at noon');
  const buoy = await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: 'check the obsolete buoy',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: tide,
      is_falling_back: true,
      'm.in_reply_to': { event_id: tide },
    },
  });
  const beaconEdit = await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: '* check the beacon buoy',
    'm.new_content': { msgtype: 'm.text', body: 'check the beacon buoy' },
    'm.relates_to': { rel_type: 'm.replace', event_id: buoy },
  });
  // A mention of the friend, who has a name, in a message of mine: the
  // homeserver names only a result's senders, so the friend's name comes from
  // what this device has stored of the room.
  await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
    displayname: 'Marta Quill',
  });
  await me.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Marta Quill: the rope is in the hold',
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${friend.userId}">Marta Quill</a>: the rope is in the hold`,
    'm.mentions': { user_ids: [friend.userId] },
  });
  await friend.send(harbor, 'On my way');
  // A pack emoji in a message, which this browser has never loaded.
  const star = await friend.upload(png(64, [230, 180, 40]));
  await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: ':star: on the mast',
    format: 'org.matrix.custom.html',
    formatted_body: `<img data-mx-emoticon src="${star}" alt=":star:" title=":star:" height="32"> on the mast`,
  });
  // A room with more matches than one page holds, three of them edited so
  // that they no longer match: the homeserver still finds and counts those.
  const logbook = await me.createRoom({ name: 'Logbook', preset: 'public_chat' });
  const anchors = [];
  for (let i = 1; i <= 45; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    anchors.push(await me.send(logbook, `Dropped anchor at mooring ${i}`));
  }
  // eslint-disable-next-line no-restricted-syntax
  for (const edited of anchors.slice(0, 3)) {
    // eslint-disable-next-line no-await-in-loop
    await me.sendEvent(logbook, 'm.room.message', {
      msgtype: 'm.text',
      body: '* Raised the line instead',
      'm.new_content': { msgtype: 'm.text', body: 'Raised the line instead' },
      'm.relates_to': { rel_type: 'm.replace', event_id: edited },
    });
  }
  const pier = await me.createRoom({
    name: 'Pier',
    preset: 'public_chat',
    creation_content: { type: 'm.space' },
  });
  const quay = await me.createRoom({ name: 'Quay', preset: 'public_chat' });
  await me.setState(pier, 'm.space.child', quay, { via: [me.server] });
  await me.setState(quay, 'm.space.parent', pier, { via: [me.server], canonical: true });
  await me.send(quay, 'No lantern on the quay either');
  const vault = await me.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });

  const context = await browser.newContext();
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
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
  // A browser can say it is offline with the homeserver in reach (one on
  // the local network, a machine without a default route): the suite makes
  // it say so for one step.
  await context.addInitScript(() => {
    const real = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');
    Object.defineProperty(Navigator.prototype, 'onLine', {
      configurable: true,
      get() {
        return /** @type {any} */ (window).diracTestOffline ? false : real?.get?.call(this);
      },
    });
  });
  page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  const began = Date.now();
  const told = (request, what) => {
    const { pathname, search: query } = new URL(request.url());
    if (!pathname.startsWith('/_matrix/client/v1/media/')) return;
    pictures.push(`${Date.now() - began} ms ${what} ${pathname.split('/').at(-1)}${query}`);
  };
  page.on('request', (request) => told(request, 'asked'));
  page.on('response', (response) => told(response.request(), response.status()));
  page.on('requestfailed', (request) => told(request, request.failure()?.errorText));

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${harbor}"]`).waitFor(PATIENCE);
  await page.locator(`[data-room-id="${vault}"]`).waitFor(PATIENCE);

  const groups = page.getByTestId('search-result-group');
  const groupOf = (roomId) =>
    page.locator(`[data-testid="search-result-group"][data-room-id="${roomId}"]`);
  // A homeserver takes a moment to index what was just sent: the search is
  // asked again until it finds something.
  const search = async (term, roomId) => {
    const input = page.locator('input[name="searchInput"]');
    await input.fill(term);
    await eventually(async () => {
      await input.press('Enter');
      return groupOf(roomId)
        .waitFor({ timeout: 4_000 })
        .then(
          () => true,
          () => false
        );
    }, PATIENCE);
  };

  // On a desktop the Find a room bar over the list names its shortcut, and
  // the rail holds no search buttons any more.
  const findBar = page.getByTestId('find-room-bar');
  await findBar.waitFor(PATIENCE);
  assert.equal(await findBar.locator('kbd').innerText(), 'Ctrl K');
  assert.equal(await findBar.getAttribute('aria-keyshortcuts'), 'Control+K');
  assert.equal(
    await page.locator('[data-testid="search-tab"], [data-testid="find-rooms-tab"]').count(),
    0
  );

  // From the home list the search covers the rooms of the home list: the room
  // inside the space is not among them.
  await page.getByTestId('home-message-search').click();
  await page.getByText('Message Search', { exact: true }).first().waitFor(PATIENCE);
  await search('lantern', harbor);
  const results = groupOf(harbor).getByTestId('search-result');
  await eventually(async () => (await results.count()) === 2);
  assert.equal(await groups.count(), 1);
  await groupOf(harbor).getByText('Harbor log', { exact: true }).waitFor();
  // Each result names its sender and marks what matched.
  const own = groupOf(harbor).locator(`[data-testid="search-result"][data-event-id="${mine}"]`);
  await own.getByText(accounts[0].user, { exact: false }).first().waitFor();
  assert.match(await own.innerText(), /Bring the lantern to the ferry/);
  // The match stands in an element of its own.
  await own.getByText('lantern', { exact: true }).waitFor();

  // A pack emoji shows as its picture, also while the browser says it is
  // offline and the homeserver answers: not as its shortcode.
  await page.evaluate(() => {
    /** @type {any} */ (window).diracTestOffline = true;
  });
  await search('mast', harbor);
  const starImage = groupOf(harbor).locator(`img[data-mxc="${star}"]`);
  await starImage.waitFor(PATIENCE);
  await eventually(
    () => starImage.evaluate((image) => image.complete && image.naturalWidth > 0),
    PATIENCE
  );
  assert.equal(
    await groupOf(harbor)
      .getByText(/:star:/)
      .count(),
    0
  );
  await page.evaluate(() => {
    /** @type {any} */ (window).diracTestOffline = false;
  });
  await search('lantern', harbor);
  await eventually(async () => (await results.count()) === 2);

  // A mentioned user is named in the result as in the timeline, from the
  // first frame the result shows: never the user ID first.
  const pill = groupOf(harbor).locator(`[data-mention-id="${friend.userId}"]`);
  await page.locator('input[name="searchInput"]').fill('rope');
  await eventually(async () => {
    await page.locator('input[name="searchInput"]').press('Enter');
    return pill.waitFor({ timeout: 4_000 }).then(
      () => true,
      () => false
    );
  }, PATIENCE);
  assert.equal(await pill.textContent(), '@Marta Quill');
  await search('lantern', harbor);
  await eventually(async () => (await results.count()) === 2);

  // Once results show, the filters fold into one row above them: the
  // Filters button (its count) and the order, the rows close under it.
  assert.equal(await page.getByTestId('search-page-filters').count(), 0);
  const controls = page.getByTestId('search-page-controls');
  await controls.waitFor(PATIENCE);
  const gap = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="search-page-controls"]');
    const first = document.querySelector('[data-testid="search-result"]');
    return Math.round(first.getBoundingClientRect().top - row.getBoundingClientRect().bottom);
  });
  assert.ok(gap < 200, `results ${gap}px under the filters`);

  // Across everything, the room in the space is found too: from the
  // filters window, which stays open while the list reads anew.
  await controls.getByRole('button', { name: /Filters/ }).click();
  const filtersWindow = page.getByTestId('search-page-filters-window');
  await filtersWindow.getByText('Every room', { exact: true }).click();
  assert.equal(
    await filtersWindow.getByText('Newest', { exact: true }).count(),
    0,
    'one order button'
  );
  await groupOf(quay).waitFor(PATIENCE);
  assert.ok(await filtersWindow.isVisible(), 'the filters window stays open');
  await filtersWindow.getByRole('button', { name: 'Done' }).click();
  await filtersWindow.waitFor({ state: 'detached', ...PATIENCE });
  await groupOf(quay).waitFor(PATIENCE);
  await groupOf(harbor).waitFor(PATIENCE);
  assert.equal(await groups.count(), 2);

  // The field, the notice of rooms not indexed here and the results share one
  // right edge.
  await page.getByTestId('side-search-not-indexed').waitFor(PATIENCE);
  const edges = await page.evaluate(() => {
    const right = (element) => Math.round(element.getBoundingClientRect().right);
    let field = document.querySelector('input[name="searchInput"]');
    // The field's drawn box: the first holder with a background of its own.
    while (field && getComputedStyle(field).backgroundColor === 'rgba(0, 0, 0, 0)') {
      field = field.parentElement;
    }
    return {
      field: right(field),
      notice: right(document.querySelector('[data-testid="side-search-not-indexed"]')),
      results: right(document.querySelector('[data-testid="search-result"]')),
    };
  });
  assert.deepEqual(
    edges,
    { field: edges.field, notice: edges.field, results: edges.field },
    `right edges: ${JSON.stringify(edges)}`
  );

  // One list: encrypted rooms are searched in it too, from this device's
  // index (`search-encrypted` covers them); there are no tabs any more.
  assert.equal(await page.getByRole('tab', { name: /Channels/ }).count(), 0);
  await groupOf(harbor).waitFor(PATIENCE);

  // A result opens its room at the message.
  await own.getByText('Open', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Harbor log', { exact: true }).waitFor(PATIENCE);
  await page
    .getByTestId('timeline')
    .getByText('Bring the lantern to the ferry', { exact: true })
    .waitFor(PATIENCE);
  assert.ok(page.url().includes(encodeURIComponent(mine)) || page.url().includes(mine));

  // A result that is an edit opens where the message it edits is: here, in
  // its thread.
  await page.getByTestId('home-message-search').click();
  await page.getByText('Message Search', { exact: true }).first().waitFor(PATIENCE);
  await search('buoy', harbor);
  const buoyHit = results.filter({ hasText: 'check the beacon buoy' });
  await buoyHit.getByText('buoy', { exact: true }).waitFor(PATIENCE);
  assert.equal(await buoyHit.getAttribute('data-event-id'), buoy);
  assert.equal(await results.count(), 1);
  await page.locator('input[name="searchInput"]').fill('obsolete');
  await page.locator('input[name="searchInput"]').press('Enter');
  await page.getByText(/Nothing matched/).waitFor(PATIENCE);
  await search('beacon', harbor);
  await groupOf(harbor)
    .getByTestId('search-result')
    .first()
    .getByText('Open', { exact: true })
    .click();
  await page.getByTestId('thread-header').waitFor(PATIENCE);
  assert.ok(page.url().includes('thread='), page.url());
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await page.getByTestId('thread-header').waitFor({ state: 'detached', ...PATIENCE });

  // The room's header searches the room alone.
  await openRoomSearchPage(page, PATIENCE);
  assert.ok(page.url().includes('rooms='));
  await search('lantern', harbor);
  assert.equal(await groups.count(), 1);
  await page
    .locator(`[data-room-id="${harbor}"]:not([data-testid])`)
    .getByText('Harbor log', { exact: true })
    .click();
  await page.getByTestId('room-title').getByText('Harbor log', { exact: true }).waitFor(PATIENCE);

  // Message Search in the home list leaves the room for its search.
  await page.getByTestId('home-message-search').click();
  await page.locator('input[name="searchInput"]').waitFor(PATIENCE);

  // Inside the space, the search covers the space's rooms.
  await page.locator(`button[data-id="${pier}"]`).click(PATIENCE);
  await page.getByRole('link', { name: 'Message Search' }).click();
  await search('lantern', quay);
  assert.equal(await groups.count(), 1);
  await groupOf(quay).getByText('No lantern on the quay either').waitFor();

  // The account changes its ignore list while a search is open. Both the
  // rows and the total must reflect it, even on a server that counts ignored
  // senders in its search response.
  await page.getByTestId('home-tab').click();
  await page.getByTestId('home-message-search').click();
  await search('lantern', harbor);
  await eventually(async () => (await results.count()) === 2, PATIENCE);
  await me.setAccountData('m.ignored_user_list', { ignored_users: { [friend.userId]: {} } });
  await eventually(async () => {
    await page.locator('input[name="searchInput"]').press('Enter');
    return (await results.count()) === 1;
  }, PATIENCE);
  await page.getByText('1 result', { exact: true }).waitFor(PATIENCE);
  assert.equal(await own.count(), 1);
  await me.setAccountData('m.ignored_user_list', { ignored_users: {} });
  await eventually(async () => (await results.count()) === 2, PATIENCE);

  // The result predates this room-specific profile, so a historical profile
  // returned by the search endpoint would name the sender as Marta Quill.
  await friend.setState(harbor, 'm.room.member', friend.userId, {
    membership: 'join',
    displayname: 'Marta North',
    avatar_url: await friend.upload(png(96, [90, 120, 165])),
  });
  const renamed = results.filter({ hasText: 'The lantern is in the shed' });
  const portrait = renamed.locator('img[alt="Marta North"][data-image-loaded]');
  const pictured = () =>
    portrait.waitFor(PATIENCE).catch(async (error) => {
      const row = await renamed.evaluate((one) => one.outerHTML).catch(String);
      console.error(['ROW', row.slice(0, 3000)].join(': '));
      console.error(['PICTURES', ...pictures.slice(-20)].join('\n  '));
      throw error;
    });
  // Both come by themselves to the results on the screen.
  await renamed.getByText('Marta North', { exact: true }).waitFor(PATIENCE);
  await pictured();
  await eventually(async () => {
    await page.locator('input[name="searchInput"]').press('Enter');
    return renamed
      .getByText('Marta North', { exact: true })
      .waitFor({ timeout: 1500 })
      .then(
        () => true,
        () => false
      );
  }, PATIENCE);
  await pictured();

  // The count is the rows loaded, with a plus while more can load: it never
  // goes down as pages load, and once the last page is in it is the number
  // of rows on screen, not the homeserver's count, which takes in the three
  // edited matches.
  const counts = await page.evaluateHandle(() => {
    const seen = [];
    const sample = () => {
      const text = document.querySelector('[data-testid="search-result-count"]')?.textContent;
      const rows = document.querySelectorAll('[data-testid="search-result"]').length;
      const last = seen.at(-1);
      if (text && (last?.text !== text || last?.rows !== rows)) seen.push({ text, rows });
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    return { seen, observer };
  });
  await search('anchor', logbook);
  // The homeserver may still be indexing what was sent: asked again until
  // it has all of it.
  // Each new search starts its pages over: it is asked again only once the
  // pages it loaded reached their end.
  const countText = page.getByTestId('search-result-count');
  await eventually(
    async () => {
      const ended = await eventually(
        async () => {
          await scrollResultsToEnd(page);
          return !(await countText.textContent().catch(() => '+'))?.includes('+');
        },
        { timeout: 30_000, every: 500 }
      ).then(
        () => true,
        () => false
      );
      if (ended && (await countText.textContent()) === '42 results') return true;
      await page.locator('input[name="searchInput"]').press('Enter');
      return false;
    },
    { timeout: 180_000 }
  );
  assert.equal((await loadedResults(page)).length, 42);
  const seenCounts = await counts.evaluate(({ seen, observer }) => {
    observer.disconnect();
    return seen;
  });
  await counts.dispose();
  let before = 0;
  seenCounts.forEach(({ text, rows }) => {
    // Before any row the line says "Searching…": no count yet.
    if (text === 'Searching…') return;
    const shown = Number.parseInt(text, 10);
    assert.ok(shown >= before, `the count went down: ${JSON.stringify(seenCounts)}`);
    before = shown;
    // The list draws only the groups near the screen: never more rows
    // than the count, which counts every row loaded.
    assert.match(text, /^\d+(\+ results| results?)$/);
    assert.ok(shown >= rows, `more rows than the count: ${JSON.stringify(seenCounts)}`);
  });
  assert.ok(
    seenCounts.some(({ text }) => text.includes('+')),
    `no count said more could load: ${JSON.stringify(seenCounts)}`
  );

  // The edit whose text an open result shows is deleted: the result goes,
  // since what the message says now no longer matches.
  await search('beacon', harbor);
  const beaconHit = results.filter({ hasText: 'check the beacon buoy' });
  await beaconHit.waitFor(PATIENCE);
  await friend.put(
    `/rooms/${encodeURIComponent(harbor)}/redact/${encodeURIComponent(beaconEdit)}/delete-edit`,
    {}
  );
  await beaconHit.waitFor({ state: 'detached', timeout: 15_000 });
  assert.equal(await page.getByText('check the beacon buoy').count(), 0);

  // A deletion arrives while the results are open. The row goes away
  // without opening the room or submitting the search again.
  await search('keelhaul', harbor);
  const deletedHit = results.filter({ hasText: 'Keelhaul the old line' });
  await deletedHit.waitFor(PATIENCE);
  await friend.put(
    `/rooms/${encodeURIComponent(harbor)}/redact/${encodeURIComponent(toDelete)}/delete-hit`,
    {}
  );
  await deletedHit.waitFor({ state: 'detached', timeout: 15_000 });
  await page.locator('input[name="searchInput"]').press('Enter');
  await page.getByText(/Nothing matched/).waitFor(PATIENCE);
  assert.equal(await deletedHit.count(), 0);

  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(0, 1500)].join(': '));
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      home: true,
      global: true,
      space: true,
      open: true,
      count: true,
    })
  );
} finally {
  await browser.close();
}
