// Drives the inbox's list of notifications in the real app against a real
// homeserver: the unread messages the homeserver notified about, as this
// device's rules list them, their actions and context, paging, and opening
// one in its room or thread. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const engines = { chromium, firefox, webkit };
const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = engines[browserName]
  ? await engines[browserName].launch({ headless: true })
  : await chromium.launch({ channel: browserName, headless: true });

const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
let kept = true;
let listNotifications;
const pageRequests = [];
const proxy = await matrixProxy(homeserver, (method, url) => {
  if (!listNotifications || method !== 'GET' || url.pathname !== '/_matrix/client/v3/notifications')
    return undefined;
  const from = url.searchParams.get('from') ?? '';
  pageRequests.push(from);
  return listNotifications(from);
});

const checkGroupActions = async (me, friend) => {
  const room = await friend.createRoom({ name: 'Ferry updates', preset: 'public_chat' });
  await me.join(room);
  const roomPath = `/rooms/${encodeURIComponent(room)}`;
  const readMarker = () =>
    me
      .get(`/user/${encodeURIComponent(me.userId)}${roomPath}/account_data/m.fully_read`)
      .catch(() => undefined);
  const notify = (body, relation = undefined) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
      ...(relation && { 'm.relates_to': relation }),
    });

  const thread = await friend.send(room, 'Which boat are we taking?');
  const older = await notify('The oldest ferry update');
  // Enough rows to put the paging trigger below the first screen.
  let latestMain;
  for (let i = 0; i < 12; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    latestMain = await notify(`Ferry update ${i + 1}`);
  }
  const reply = await notify('The blue boat', {
    rel_type: 'm.thread',
    event_id: thread,
    'm.in_reply_to': { event_id: thread },
  });
  const fallback = await notify('I will meet you there', {
    rel_type: 'm.thread',
    event_id: thread,
    is_falling_back: true,
    'm.in_reply_to': { event_id: reply },
  });

  // Use real events and receipts on all three servers. Supply just the
  // notifications endpoint so that pagination has the same two pages even
  // on a homeserver that does not keep a notifications list.
  const messages = (await friend.latest(room, 30)).filter((event) =>
    event.content?.['m.mentions']?.user_ids?.includes(me.userId)
  );
  listNotifications = async (from) => {
    const mainRead = (await readMarker())?.event_id === latestMain;
    return {
      body: {
        next_token: from ? undefined : 'older',
        notifications: messages
          .filter((event) => (from ? event.event_id === older : event.event_id !== older))
          .map((event) => ({
            room_id: room,
            ts: event.origin_server_ts,
            event,
            read: mainRead && event.content['m.relates_to']?.rel_type !== 'm.thread',
          })),
      },
    };
  };

  await page.getByTestId('home-tab').click();
  await page.locator(`[data-room-id="${room}"]`).waitFor(PATIENCE);
  // Start with an empty query cache so a refresh cannot replay pages from
  // the earlier check of the homeserver's own notifications list.
  await page.reload();
  await page.locator(`[data-room-id="${room}"]`).waitFor(PATIENCE);
  await page.getByTestId('inbox-tab').click();
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const group = list.locator(`[data-testid="search-result-group"][data-room-id="${room}"]`).first();
  const row = (id) => group.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  await row(reply)
    .getByRole('button', { name: /Which boat are we taking/ })
    .waitFor(PATIENCE);
  await row(fallback).getByText('I will meet you there', { exact: true }).waitFor(PATIENCE);
  assert.equal(
    await row(fallback)
      .getByRole('button', { name: /The blue boat/ })
      .count(),
    0
  );
  await eventually(() => pageRequests.includes(''), PATIENCE);
  assert.equal(pageRequests.includes('older'), false);

  const filter = list.getByText('Filter', { exact: true });
  await filter.hover();
  await page.mouse.wheel(0, 10_000);
  await eventually(() => pageRequests.includes('older'), PATIENCE);
  await row(older).waitFor(PATIENCE);
  const top = page.getByRole('button', { name: 'Scroll to Top' });
  await top.click();
  await top.waitFor({ state: 'hidden', ...PATIENCE });
  assert.ok(await filter.evaluate((element) => element.getBoundingClientRect().top >= 0));

  await group.getByRole('button', { name: 'Mark as Read' }).click();
  await eventually(async () => (await readMarker())?.event_id === latestMain, PATIENCE);
  await row(latestMain).waitFor({ state: 'detached', ...PATIENCE });
  await row(reply).getByRole('button', { name: 'Open' }).click();
  await page
    .getByTestId('room-title')
    .getByText('Ferry updates', { exact: true })
    .waitFor(PATIENCE);
  await eventually(() => {
    const [path, query] = new URL(page.url()).hash.split('?');
    return (
      decodeURIComponent(path).includes(reply) &&
      new URLSearchParams(query).get('thread') === thread
    );
  }, PATIENCE);
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const localpart = me.userId.slice(1).split(':')[0];

  // Someone writes in a room the account is in, once naming it, and once
  // in a direct chat.
  const direct = await friend.createRoom({ is_direct: true, invite: [me.userId] });
  await me.join(direct);
  await me.setAccountData('m.direct', { [friend.userId]: [direct] });
  await friend.send(direct, 'Are you on the ferry?');
  const harbor = await friend.createRoom({
    name: 'Harbor',
    preset: 'public_chat',
    invite: [me.userId],
  });
  await me.join(harbor);
  await friend.send(harbor, 'The ferry is late again');
  const mention = await friend.sendEvent(harbor, 'm.room.message', {
    msgtype: 'm.text',
    body: `${localpart}: can you take the next one?`,
    'm.mentions': { user_ids: [me.userId] },
  });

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
      },
    })
  );
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));

  await page.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.locator(`[data-room-id="${harbor}"]`).waitFor(PATIENCE);

  // Without invites, the inbox opens on the notifications.
  await page.getByTestId('inbox-tab').click();
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const unsupported = list.getByText('does not keep a list of notifications');
  const group = list.locator(`[data-testid="search-result-group"][data-room-id="${harbor}"]`);
  const directGroup = list.locator(`[data-testid="search-result-group"][data-room-id="${direct}"]`);
  await Promise.race([group.waitFor(PATIENCE), unsupported.waitFor(PATIENCE)]);
  if ((await unsupported.count()) > 0) {
    // Some homeservers keep no such list; the page says so and that is all.
    kept = false;
  } else {
    // By the default rules, a message in a direct chat notifies, and in a
    // group only the one that names the account does: the other only marks
    // the room unread. Each is listed with who wrote it.
    const results = group.getByTestId('search-result');
    const directResults = directGroup.getByTestId('search-result');
    await eventually(async () => {
      await page.getByRole('button', { name: 'Refresh' }).click();
      return (await results.count()) === 1 && (await directResults.count()) === 1;
    }, PATIENCE);
    await results.first().getByText('can you take the next one?', { exact: false }).waitFor();
    await directResults.first().getByText('Are you on the ferry?').waitFor();
    assert.equal(await group.getByText('The ferry is late again').count(), 0);

    // Both ping by the default rules (every message in a direct chat is a
    // mention), so "Highlighted" keeps both.
    await list.getByText('Highlighted', { exact: true }).click();
    await eventually(
      async () => (await results.count()) === 1 && (await directResults.count()) === 1,
      PATIENCE
    );
    await results.first().getByText('can you take the next one?', { exact: false }).waitFor();

    // A notification opens its room at the message.
    await results.first().getByText('Open', { exact: true }).click();
    await page.getByTestId('room-title').getByText('Harbor', { exact: true }).waitFor(PATIENCE);
    await eventually(
      () => page.url().includes(encodeURIComponent(mention)) || page.url().includes(mention)
    );
  }

  await checkGroupActions(me, friend);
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
      list: kept ? true : 'not kept by this homeserver',
      groupRead: true,
      replies: true,
      pagination: true,
      scrollToTop: true,
    })
  );
} finally {
  await browser.close();
  proxy.close();
}
