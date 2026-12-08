// Drives the message search in the real app against a real homeserver: the
// homeserver's search over rooms that are not encrypted, from the home list,
// from a space and across everything, and opening a result in its room. It
// needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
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
  await friend.sendEvent(harbor, 'm.room.message', {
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
  page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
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

  // From the sidebar the search covers the rooms of the home list: the room
  // inside the space is not among them.
  await page.getByTestId('search-tab').click();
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

  // Across everything, the room in the space is found too.
  await page.getByText('Global', { exact: true }).click();
  await groupOf(quay).waitFor(PATIENCE);
  await groupOf(harbor).waitFor(PATIENCE);
  assert.equal(await groups.count(), 2);

  // Encrypted rooms have a tab of their own, searched from this device's
  // index; `search-encrypted` covers it. Nothing in them matches here, or
  // the browser has no place to keep an index and the tab says so.
  await page.getByRole('tab', { name: 'Encrypted Channels', exact: true }).click();
  await page
    .getByText(/only includes messages this device has already indexed|storage is unavailable/)
    .waitFor(PATIENCE);
  assert.equal(await groups.count(), 0);
  await page.getByRole('tab', { name: 'Unencrypted Channels' }).click();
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
  await page.getByTestId('search-tab').click();
  await page.getByText('Message Search', { exact: true }).first().waitFor(PATIENCE);
  await search('buoy', harbor);
  const buoyHit = results.filter({ hasText: 'check the beacon buoy' });
  await buoyHit.getByText('buoy', { exact: true }).waitFor(PATIENCE);
  assert.equal(await buoyHit.getAttribute('data-event-id'), buoy);
  assert.equal(await results.count(), 1);
  await page.locator('input[name="searchInput"]').fill('obsolete');
  await page.locator('input[name="searchInput"]').press('Enter');
  await page.getByText(/No results found for/).waitFor(PATIENCE);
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
  await page.getByRole('button', { name: 'Search in this room' }).click();
  await page.locator('input[name="searchInput"]').waitFor(PATIENCE);
  assert.ok(page.url().includes('rooms='));
  await search('lantern', harbor);
  assert.equal(await groups.count(), 1);
  await page
    .locator(`[data-room-id="${harbor}"]:not([data-testid])`)
    .getByText('Harbor log', { exact: true })
    .click();
  await page.getByTestId('room-title').getByText('Harbor log', { exact: true }).waitFor(PATIENCE);

  // The rail's search leaves the room for the search of the home list.
  await page.getByTestId('search-tab').click();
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
  await page.getByTestId('search-tab').click();
  await search('lantern', harbor);
  await eventually(async () => (await results.count()) === 2, PATIENCE);
  await me.setAccountData('m.ignored_user_list', { ignored_users: { [friend.userId]: {} } });
  await eventually(async () => {
    await page.locator('input[name="searchInput"]').press('Enter');
    return (await results.count()) === 1;
  }, PATIENCE);
  await page.getByText('1 total result', { exact: true }).waitFor(PATIENCE);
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
  await renamed.locator('img[alt="Marta North"][data-image-loaded]').waitFor(PATIENCE);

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
  await page.getByText(/No results found for/).waitFor(PATIENCE);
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
    JSON.stringify({ browser: browserName, home: true, global: true, space: true, open: true })
  );
} finally {
  await browser.close();
}
