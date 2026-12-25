// Old Direct and Inbox addresses in the real app (hash router), against a
// real homeserver: every form an old link, bookmark or history entry can
// have, written as the router still reads it, arrives at its place in Home
// with its room, event, thread, query and fragment, settles there, and leaves
// no entry that Back would return to. An old entry reached by Back or Forward
// takes its own place in history. It needs what the `app` suite needs; see
// the README.
import assert from 'node:assert/strict';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import { device, keepLinkPreviewsOff } from './support/homeserver.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 3) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and three DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}
const PATIENCE = { timeout: 30_000 };
const browser = await launchBackendBrowser(process.env.BACKEND_TEST_BROWSER ?? 'chromium');
const errors = [];
const enc = encodeURIComponent;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

try {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const stranger = await device(homeserver, accounts[2]);
  const aliasName = `addr-lounge-${Date.now().toString(36)}`;
  const lounge = await me.createRoom({
    name: 'Address Lounge',
    preset: 'public_chat',
    room_alias_name: aliasName,
  });
  const alias = `#${aliasName}:${me.server}`;
  await friend.join(lounge);
  const loungeEvent = await friend.send(lounge, 'Lounge for old addresses');
  const chat = await me.createRoom({
    name: 'Address Chat',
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
  const chatEvent = await friend.send(chat, 'Chat for old addresses');
  const threadReply = 'A reply in the old thread';
  await friend.sendEvent(chat, 'm.room.message', {
    msgtype: 'm.text',
    body: threadReply,
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: chatEvent,
      is_falling_back: true,
      'm.in_reply_to': { event_id: chatEvent },
    },
  });
  const invite = await friend.createRoom({ name: 'Address Invite', preset: 'private_chat' });
  await friend.invite(invite, me.userId);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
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
  let page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await keepLinkPreviewsOff(page);
  await page.goto(`${base}/#/login/${enc(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.getByTestId('home-room-list').locator(`[data-room-id="${chat}"]`).waitFor(PATIENCE);

  const timelineText = (text) => () => page.getByTestId('timeline').getByText(text).first();
  const list = () => page.getByTestId('home-room-list');
  const boxOf = (title) => page.locator('form[data-create]').getByRole('heading', { name: title });
  const urlOf = (address) => new RegExp(`^${escape(base)}/${escape(address)}$`);
  const at = (address) => urlOf(address);

  /** @type {[string, RegExp, () => import('playwright-core').Locator][]} [old address, where it leads, what shows there] */
  const table = [
    ['#/direct/', at('#/home/'), () => list()],
    ['#/direct', at('#/home/'), () => list()],
    ['#/DIRECT/', at('#/home/'), () => list()],
    ['#/d%69rect/', at('#/home/'), () => list()],
    [`#/direct/${enc(chat)}/`, at(`#/home/${enc(chat)}/`), timelineText('Chat for old addresses')],
    [`#/direct/${enc(chat)}`, at(`#/home/${enc(chat)}`), timelineText('Chat for old addresses')],
    [`#/direct/${enc(chat)}//`, at(`#/home/${enc(chat)}/`), timelineText('Chat for old addresses')],
    [
      `#/d%69rect/${enc(chat)}/`,
      at(`#/home/${enc(chat)}/`),
      timelineText('Chat for old addresses'),
    ],
    [
      `#/direct/${enc(chat)}/${enc(chatEvent)}/`,
      at(`#/home/${enc(chat)}/${enc(chatEvent)}/`),
      timelineText('Chat for old addresses'),
    ],
    [
      `#/direct/${enc(chat)}/?thread=${enc(chatEvent)}`,
      at(`#/home/${enc(chat)}/?thread=${enc(chatEvent)}`),
      () => page.getByTestId('thread-header'),
    ],
    [
      `#/direct/${enc(alias)}/`,
      at(`#/home/${enc(alias)}/`),
      timelineText('Lounge for old addresses'),
    ],
    [
      `#/direct/${enc(lounge)}/${enc(loungeEvent)}/?viaServers=${enc(me.server)}`,
      at(`#/home/${enc(lounge)}/${enc(loungeEvent)}/?viaServers=${enc(me.server)}`),
      timelineText('Lounge for old addresses'),
    ],
    [
      `#/direct/${enc(chat)}/#part`,
      at(`#/home/${enc(chat)}/#part`),
      timelineText('Chat for old addresses'),
    ],
    // A chat that exists opens instead of the form that starts one.
    [
      `#/direct/create/?userId=${enc(friend.userId)}`,
      new RegExp(`^${escape(base)}/#/home/![^/?#]+$`),
      () => page.getByTestId('timeline'),
    ],
    [
      `#/direct/create/?userId=${enc(stranger.userId)}`,
      at(`#/home/new-chat/?userId=${enc(stranger.userId)}`),
      () => page.getByRole('button', { name: 'Start chat' }),
    ],
    [
      `#/direct/cr%65ate/?userId=${enc(stranger.userId)}`,
      at(`#/home/new-chat/?userId=${enc(stranger.userId)}`),
      () => page.getByRole('button', { name: 'Start chat' }),
    ],
    [
      `#/direct/create//?userId=${enc(stranger.userId)}`,
      at(`#/home/new-chat/?userId=${enc(stranger.userId)}`),
      () => page.getByRole('button', { name: 'Start chat' }),
    ],
    [
      '#/inbox/',
      at('#/home/notifications/'),
      () => page.getByRole('heading', { name: 'Notifications', exact: true }),
    ],
    [
      '#/inbox/notifications/?only=highlight',
      at('#/home/notifications/?only=highlight'),
      () => page.getByRole('heading', { name: 'Notifications', exact: true }),
    ],
    ['#/inbox/invites/', at('#/home/invites/'), () => page.getByText('Address Invite')],
    ['#/inbox/invites//', at('#/home/invites/'), () => page.getByText('Address Invite')],
    ['#/inbox/inv%69tes/', at('#/home/invites/'), () => page.getByText('Address Invite')],
    [
      '#/%69nbox/',
      at('#/home/notifications/'),
      () => page.getByRole('heading', { name: 'Notifications', exact: true }),
    ],
    ['#/home/join/', at('#/home/'), () => list()],
    ['#/home/j%6Fin/', at('#/home/'), () => list()],
    // What creates something opens its box over the start page.
    ['#/create', at('#/home/'), () => boxOf('Create a space')],
    ['#/home/create/', at('#/home/'), () => boxOf('Create a room')],
  ];

  // Each opened cold, as a bookmark or a link from elsewhere.
  const results = [];
  // eslint-disable-next-line no-restricted-syntax
  for (const [address, target, shown] of table) {
    // eslint-disable-next-line no-await-in-loop
    await page.close();
    // eslint-disable-next-line no-await-in-loop
    page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    // eslint-disable-next-line no-await-in-loop
    await page.goto('about:blank');
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${base}/${address}`);
    // eslint-disable-next-line no-await-in-loop
    const arrived = await page
      .waitForURL(target, PATIENCE)
      .then(() => shown().first().waitFor(PATIENCE))
      .then(() => true)
      .catch(() => false);
    // It stays there: nothing sends it on again.
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(500);
    const settled = arrived && target.test(page.url());
    // eslint-disable-next-line no-await-in-loop
    await page.goBack({ waitUntil: 'commit', timeout: 10_000 }).catch(() => undefined);
    // eslint-disable-next-line no-await-in-loop
    const left = await page
      .waitForURL('about:blank', { timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    results.push({ address, arrived, settled, left, at: page.url().replace(base, '') });
  }
  const wrong = results.filter((result) => !result.arrived || !result.settled || !result.left);
  assert.deepEqual(wrong, [], 'old addresses that did not arrive, settle or let Back leave');

  // Followed inside the app, such an address opens the box over the room that
  // is open; Escape closes it, and Back leads out of the room as before.
  await page.close();
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/#/home/${enc(lounge)}/`);
  await timelineText('Lounge for old addresses')().waitFor(PATIENCE);
  await list().locator(`[data-room-id="${chat}"]`).click(PATIENCE);
  await timelineText('Chat for old addresses')().waitFor(PATIENCE);
  const room = page.url();
  await page.evaluate(() => {
    const kept = document.querySelector('[data-testid="timeline"]');
    kept?.setAttribute('data-kept', 'true');
    const link = document.createElement('a');
    link.href = '#/create';
    document.body.append(link);
    link.click();
    link.remove();
  });
  await boxOf('Create a space').waitFor(PATIENCE);
  assert.equal(page.url(), room, 'the room under the box keeps its address');
  assert.equal(await page.locator('[data-testid="timeline"][data-kept]').count(), 1);
  await page.keyboard.press('Escape');
  await boxOf('Create a space').waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(page.url(), room);
  // The browser made an entry for the address, which is the room's now.
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForTimeout(500);
  assert.equal(page.url(), room, 'the address is not opened again');
  assert.equal(await boxOf('Create a space').count(), 0);
  await page.goBack({ waitUntil: 'commit' });
  await timelineText('Lounge for old addresses')().waitFor(PATIENCE);

  // An old address with Add Account in its query: the dialog opens over the
  // Home page it leads to, and Cancel leaves that page, not the old address.
  /** @type {[string, RegExp, RegExp, () => import('playwright-core').Locator][]} */
  const withDialog = [
    ['#/direct/?addAccount=1', at('#/home/?addAccount=1'), at('#/home/'), () => list()],
    [
      `#/direct/${enc(chat)}/?addAccount=1`,
      at(`#/home/${enc(chat)}/?addAccount=1`),
      at(`#/home/${enc(chat)}/`),
      timelineText('Chat for old addresses'),
    ],
    [
      '#/inbox/?addAccount=1',
      at('#/home/notifications/?addAccount=1'),
      at('#/home/notifications/'),
      () => page.getByRole('heading', { name: 'Notifications', exact: true }),
    ],
  ];
  // eslint-disable-next-line no-restricted-syntax
  for (const [address, open, under, shown] of withDialog) {
    // eslint-disable-next-line no-await-in-loop
    await page.close();
    // eslint-disable-next-line no-await-in-loop
    page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    // eslint-disable-next-line no-await-in-loop
    await page.goto('about:blank');
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${base}/${address}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL(open, PATIENCE);
    const dialog = page.getByTestId('add-account');
    // eslint-disable-next-line no-await-in-loop
    await dialog.locator('input[name="usernameInput"]').waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await shown()
      .first()
      .waitFor({ state: 'attached', ...PATIENCE });
    // eslint-disable-next-line no-await-in-loop
    await page.getByRole('button', { name: 'Cancel' }).click();
    // eslint-disable-next-line no-await-in-loop
    await dialog.waitFor({ state: 'detached', ...PATIENCE });
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL(under, PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await shown().first().waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(500);
    assert.match(page.url(), under, `${address}: Cancel left ${page.url()}`);
    // eslint-disable-next-line no-await-in-loop
    await page.goBack({ waitUntil: 'commit' });
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL('about:blank', PATIENCE);
  }

  // An old address that carries a login token: the token is taken out of the
  // address before anything reads it and signs nobody in; the address still
  // leads to its place in Home, in the account that is open.
  /** @type {[string, RegExp, () => import('playwright-core').Locator][]} */
  const withToken = [
    [
      `?loginToken=forged-token-for-test#/direct/${enc(chat)}/`,
      at(`#/home/${enc(chat)}/`),
      timelineText('Chat for old addresses'),
    ],
    [
      '#/inbox/?loginToken=forged-token-for-test',
      at('#/home/notifications/'),
      () => page.getByRole('heading', { name: 'Notifications', exact: true }),
    ],
  ];
  // eslint-disable-next-line no-restricted-syntax
  for (const [address, target, shown] of withToken) {
    // eslint-disable-next-line no-await-in-loop
    await page.close();
    // eslint-disable-next-line no-await-in-loop
    page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    // eslint-disable-next-line no-await-in-loop
    await page.goto('about:blank');
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${base}/${address}`);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForURL(target, PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await shown().first().waitFor(PATIENCE);
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(1000);
    assert.match(page.url(), target, `${address}: moved on to ${page.url()}`);
    assert.ok(!page.url().includes('loginToken'), `${address}: the token stayed in the address`);
    // The account that was open is still the one shown.
    // eslint-disable-next-line no-await-in-loop
    await list().locator(`[data-room-id="${chat}"]`).waitFor(PATIENCE);
  }

  // Followed inside the app, an old address arrives at its place, and Back
  // returns to the page before it.
  await page.goto(`${base}/#/home/${enc(lounge)}/`);
  await timelineText('Lounge for old addresses')().waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/direct/${enc(chat)}/`);
  await page.waitForURL(urlOf(`#/home/${enc(chat)}/`), PATIENCE);
  await timelineText('Chat for old addresses')().waitFor(PATIENCE);
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForURL(urlOf(`#/home/${enc(lounge)}/`), PATIENCE);
  await page.goForward({ waitUntil: 'commit' });
  await page.waitForURL(urlOf(`#/home/${enc(chat)}/`), PATIENCE);

  // An old entry already in history, as one an earlier version left: Back
  // to it arrives at its place, and Back again goes on past it.
  await page.goto(`${base}/#/home/${enc(lounge)}/`);
  await timelineText('Lounge for old addresses')().waitFor(PATIENCE);
  await page.evaluate((hash) => {
    window.history.pushState(null, '', hash);
    window.history.pushState(null, '', '#/home/invites/');
  }, `#/direct/${enc(chat)}/`);
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForURL(urlOf(`#/home/${enc(chat)}/`), PATIENCE);
  await timelineText('Chat for old addresses')().waitFor(PATIENCE);
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForURL(urlOf(`#/home/${enc(lounge)}/`), PATIENCE);

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      cold: results.length,
      addAccount: withDialog.length,
      loginToken: withToken.length,
      inApp: true,
      history: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
