// What the app shows of a user the account ignores where it quotes or
// previews their messages, in the real app against a real homeserver: the
// line above a reply to a message the room shows and to one it must fetch,
// the pinned messages, the room's thread list, Recent Mentions, the
// Notifications page, a search result that answers them, and a banner. Once
// the user is ignored none of these show their name or words (a reply to
// them reads "Failed to load message", as v1.9.3 showed one when the
// homeserver gave no such message), also after a reload; once no longer
// ignored, everything shows again. Needs three accounts; see the README.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified, keepLinkPreviewsOff } from './support/homeserver.mjs';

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
const FAILED = 'Failed to load message';
// Every message of the ignored user says "Blocked", and their name is Bianca.
const LEAK = /Blocked|Bianca/;
// More than the room shows when it opens: the oldest message is fetched.
const FILLERS = 120;

const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const ignored = await device(homeserver, accounts[1]);
  const friend = await device(homeserver, accounts[2]);
  const name = (who, displayname) =>
    who.put(`/profile/${encodeURIComponent(who.userId)}/displayname`, { displayname });
  await name(ignored, 'Bianca Moreno');
  await name(friend, 'Carl Haines');

  const room = await friend.createRoom({ name: 'Harbor', preset: 'public_chat' });
  await me.join(room);
  await ignored.join(room);
  const answer = (body, eventId) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': { 'm.in_reply_to': { event_id: eventId } },
    });
  const old = await ignored.send(room, 'Blocked words from long ago');
  for (let index = 1; index <= FILLERS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(room, `filler ${index}`);
  }
  const oldAnswer = await answer('Carl answers the harbormaster long ago', old);
  const recent = await ignored.send(room, 'Blocked words just now');
  await answer('Carl answers the harbormaster just now', recent);
  const root = await friend.send(room, 'Thread about the ferry');
  await ignored.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Blocked words in the thread',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
  });
  await friend.setState(room, 'm.room.pinned_events', '', { pinned: [recent, oldAnswer] });
  await ignored.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `Blocked words naming ${me.userId}`,
    'm.mentions': { user_ids: [me.userId] },
  });
  const last = await friend.send(room, 'Carl closes the harbor');

  const context = await browser.newContext({ viewport: { width: 1380, height: 900 } });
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
  await context.addInitScript(() => {
    /** @type {any} */ (window).testNotifications = [];
    class RecordedNotification {
      static permission = 'granted';

      static requestPermission = async () => 'granted';

      constructor(title, options) {
        /** @type {any} */ (window).testNotifications.push({ title, body: options?.body });
        queueMicrotask(() => /** @type {any} */ (this).onshow?.(new Event('show')));
      }

      close() {
        this.closed = true;
      }
    }
    window.Notification = /** @type {any} */ (RecordedNotification);
    HTMLMediaElement.prototype.play = () => Promise.resolve();
  });
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  await goOnUnverified(page);
  await keepLinkPreviewsOff(page);

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);
  await me.readUpTo(room, last);

  const timeline = page.getByTestId('timeline');
  const text = async (locator) =>
    (await locator
      .first()
      .innerText()
      .catch(() => null)) ?? '';
  // The line above the answer, not the pinned event's chip in the timeline.
  const answers = {
    [old]: 'Carl answers the harbormaster long ago',
    [recent]: 'Carl answers the harbormaster just now',
  };
  const line = (eventId) =>
    timeline
      .locator('[data-item-id]')
      .filter({ has: page.getByText(answers[eventId], { exact: true }) })
      .locator(`button[data-event-id="${eventId}"]`);
  const threadRow = page.locator(`[data-thread-id="${root}"]`);
  const openRoom = async () => {
    await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
    await timeline.getByText('Carl closes the harbor', { exact: true }).waitFor(PATIENCE);
  };
  /** Holds for a while, so that a late update cannot pass unseen. */
  const stays = async (what, check) => {
    for (let look = 0; look < 10; look += 1) {
      // eslint-disable-next-line no-await-in-loop
      assert.ok(await check(), what);
      // eslint-disable-next-line no-await-in-loop
      await delay(200);
    }
  };
  const showsNothingOf = async (where, locator) => {
    const shown = await text(locator);
    assert.ok(!LEAK.test(shown), `${where} shows the ignored user: ${JSON.stringify(shown)}`);
  };

  const pins = async () => {
    await page.getByRole('button', { name: 'Pinned messages' }).click();
    const menu = page.getByRole('complementary', { name: 'Pinned Messages' });
    await menu.getByText('Carl answers the harbormaster long ago').waitFor(PATIENCE);
    // The other row has read what it shows by then.
    await delay(2000);
    const shown = await text(menu);
    // The list has the focus, and closes on Escape.
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', ...PATIENCE });
    return shown;
  };
  const mentions = async () => {
    await page.getByRole('button', { name: 'Recent mentions' }).click();
    const menu = page.getByRole('complementary', { name: 'Recent Mentions' });
    await menu.waitFor(PATIENCE);
    await delay(3000);
    const shown = await text(menu);
    // The list has the focus, and closes on Escape.
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', ...PATIENCE });
    return shown;
  };
  const notifications = async () => {
    await page.goto(`${base}/#/home/notifications/`);
    const list = page.getByTestId('inbox-notifications');
    await list
      .or(page.getByText('No new notifications'))
      .first()
      .waitFor(PATIENCE)
      .catch(() => {});
    const refresh = page.getByRole('button', { name: 'Refresh' });
    if (await refresh.count()) await refresh.first().click();
    await delay(3000);
    return text(page.locator('main').or(list).first());
  };
  const search = async () => {
    await page.goto(`${base}/#/home/search/?global=true&term=harbormaster`);
    const result = page.locator(`[data-testid="search-result"][data-event-id="${oldAnswer}"]`);
    await result.waitFor(PATIENCE);
    return result;
  };

  // Before: everything shows the user, also the quote in a search result.
  await openRoom();
  await line(recent).getByText('Blocked words just now').waitFor(PATIENCE);
  await line(old).getByText('Blocked words from long ago').waitFor(PATIENCE);
  await threadRow.getByText('Blocked words in the thread').waitFor(PATIENCE);
  // The thread's summary under its root, also after a reload (as v1.9.3).
  const rootRow = timeline
    .locator('[data-item-id]')
    .filter({ has: page.getByText('Thread about the ferry', { exact: true }) });
  await rootRow.getByText('1 reply').waitFor(PATIENCE);
  await page.reload();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);
  await openRoom();
  await rootRow.getByText('1 reply').waitFor(PATIENCE);
  const pinnedBefore = await pins();
  assert.match(pinnedBefore, /Blocked words from long ago/, 'the pinned answer quotes its message');
  const quoted = await search();
  await quoted
    .locator(`button[data-event-id="${old}"]`)
    .getByText('Blocked words from long ago')
    .waitFor(PATIENCE);

  // Ignored: nothing of the user, where the message was loaded and where it
  // was fetched, nor in a reply being written to them.
  await openRoom();
  const recentRow = timeline.locator(`[data-message-id="${recent}"]`);
  await recentRow.hover();
  await recentRow.getByRole('button', { name: 'Reply', exact: true }).click();
  const cancelReply = page.getByRole('button', { name: 'Cancel reply' });
  const replyBar = page.locator('div').filter({ has: cancelReply }).last();
  await replyBar.getByText('Blocked words just now').waitFor(PATIENCE);
  await me.setAccountData('m.ignored_user_list', { ignored_users: { [ignored.userId]: {} } });
  await eventually(async () => !LEAK.test(await text(replyBar)), PATIENCE);
  await stays(
    'the reply being written shows the ignored user',
    async () => !LEAK.test(await text(replyBar))
  );
  await cancelReply.click();
  const ignoredNow = async (when) => {
    await line(recent).getByText(FAILED).waitFor(PATIENCE);
    await line(old).getByText(FAILED).waitFor(PATIENCE);
    // The thread's row shows the message it starts at, or is gone while
    // that cannot be loaded; never the ignored user's reply.
    await eventually(async () => !LEAK.test(await text(threadRow)), PATIENCE);
    await stays(`${when}: a reply line shows the ignored user`, async () => {
      const shown = (await text(line(recent))) + (await text(line(old)));
      return !LEAK.test(shown);
    });
    await stays(
      `${when}: the thread list shows the ignored user`,
      async () => !LEAK.test(await text(threadRow))
    );
    await showsNothingOf(`${when}: the timeline`, timeline);
    const pinned = await pins();
    assert.ok(!LEAK.test(pinned), `${when}: the pinned messages show the ignored user: ${pinned}`);
    const mentioned = await mentions();
    assert.ok(
      !LEAK.test(mentioned),
      `${when}: Recent Mentions shows the ignored user: ${mentioned}`
    );
    const listed = await notifications();
    assert.ok(!LEAK.test(listed), `${when}: Notifications shows the ignored user: ${listed}`);
    const result = await search();
    await result.locator(`button[data-event-id="${old}"]`).getByText(FAILED).waitFor(PATIENCE);
    await showsNothingOf(`${when}: the search result`, result);
    await openRoom();
  };
  await ignoredNow('ignored');

  // No banner for what they send now.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    /** @type {any} */ (window).testNotifications = [];
  });
  await page.goto(`${base}/#/home/`);
  await ignored.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `Blocked words naming ${me.userId} again`,
    'm.mentions': { user_ids: [me.userId] },
  });
  const control = await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `Carl names ${me.userId}`,
    'm.mentions': { user_ids: [me.userId] },
  });
  const banners = await eventually(async () => {
    const shown = await page.evaluate(() => /** @type {any} */ (window).testNotifications);
    return shown.some((banner) => /Carl/.test(banner.body ?? '')) && shown;
  }, PATIENCE);
  assert.ok(!banners.some((banner) => LEAK.test(JSON.stringify(banner))), JSON.stringify(banners));
  await page.evaluate(() => {
    delete (/** @type {any} */ (document).hasFocus);
    document.dispatchEvent(new FocusEvent('focusin'));
  });
  await me.readUpTo(room, control);

  // Again after a reload.
  await page.reload();
  await page.locator(`[data-room-id="${room}"]`).first().waitFor(PATIENCE);
  await openRoom();
  await ignoredNow('after a reload');

  // No longer ignored: all of it shows again.
  await me.setAccountData('m.ignored_user_list', { ignored_users: {} });
  await line(recent).getByText('Blocked words just now').waitFor(PATIENCE);
  await line(old).getByText('Blocked words from long ago').waitFor(PATIENCE);
  await threadRow.getByText('Blocked words in the thread').waitFor(PATIENCE);
  const pinnedAfter = await pins();
  assert.match(pinnedAfter, /Blocked words from long ago/, 'the pinned answer quotes it again');
  const again = await search();
  await again
    .locator(`button[data-event-id="${old}"]`)
    .getByText('Blocked words from long ago')
    .waitFor(PATIENCE);

  // A search shown again keeps what it read before only until the quote is
  // read again, at once: a message deleted meanwhile does not stay quoted.
  await page.goto(`${base}/#/home/${encodeURIComponent(room)}/`);
  await timeline.getByText('Carl closes the harbor', { exact: true }).waitFor(PATIENCE);
  await ignored.put(
    `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(old)}/${Date.now()}`,
    {}
  );
  await ignored.send(room, 'After the deletion');
  await timeline.getByText('After the deletion', { exact: true }).waitFor(PATIENCE);
  await page.goto(`${base}/#/home/search/?global=true&term=harbormaster`);
  const revisited = page
    .locator(`[data-testid="search-result"][data-event-id="${oldAnswer}"]`)
    .locator(`button[data-event-id="${old}"]`);
  await revisited.waitFor(PATIENCE);
  await eventually(async () => !(await text(revisited)).includes('Blocked words from long ago'), {
    timeout: 2_000,
  });
  await stays(
    'a search shown again quotes a deleted message',
    async () => !(await text(revisited)).includes('Blocked words from long ago')
  );
  await context.close();
};

try {
  try {
    await run();
  } catch (error) {
    const shown = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    console.error(['PAGE', shown.slice(-2500)].join(': '));
    const lines = consoleLines.filter((entry) => !entry.includes('externalized')).slice(-15);
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      replyLines: true,
      pinnedCards: true,
      threadList: true,
      threadSummaryAfterReload: true,
      recentMentions: true,
      notifications: true,
      searchQuote: true,
      banner: true,
      afterReload: true,
      backWhenNoLongerIgnored: true,
      replyBeingWritten: true,
      searchShownAgain: true,
    })
  );
} finally {
  await browser.close();
}
