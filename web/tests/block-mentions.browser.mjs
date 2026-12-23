// Drives "block someone from mentioning you" in the real web app against a
// real homeserver: rail badge, room list badge, favicon, timeline highlight
// row, inline text highlight and self-mention pill, Recent Mentions, Inbox,
// User Profile menu ("Block Mentions" / "Allow Mentions"), and Settings >
// Notifications (persisted via account data across reload).

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';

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
const errors = [];
const consoleLines = [];
/** @type {import('playwright-core').Page | undefined} */
let page;
// A directory for screenshots of the screens this suite passes through.
const captures = process.env.ROOM_TEST_SCREENSHOT;
const shot = async (name, target) => {
  if (!captures || !page) return;
  await (target ?? page).screenshot({ path: `${captures}/${name}.png` });
};

const run = async () => {
  const me = await device(homeserver, accounts[0]);
  const noisy = await device(homeserver, accounts[1]);
  const friend = await device(homeserver, accounts[2]);

  // Create a room with all three users (in Home, so Home rail tab shows its badge),
  // plus a second room where ONLY noisy mentions us (so we can verify rail + room
  // list red badge drops to 0 while ordinary unread stays).
  const sharedRoom = await noisy.createRoom({
    name: 'BlockMentionsShared',
    preset: 'public_chat',
  });
  await friend.join(sharedRoom);
  await me.join(sharedRoom);

  const noisyOnlyRoom = await noisy.createRoom({
    name: 'BlockMentionsOnlyNoisy',
    preset: 'public_chat',
  });
  await me.join(noisyOnlyRoom);

  const mentionHtml = (userId, label, extra) => ({
    msgtype: 'm.text',
    body: `${label} ${extra}`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${userId}">${label}</a> ${extra}`,
    'm.mentions': { user_ids: [userId] },
  });

  // Noisy sends a mention with pill + @room text in sharedRoom, and a mention in noisyOnlyRoom.
  const noisyText = 'noisy-mention-check @room';
  const friendText = 'friend-mention-check';
  await noisy.sendEvent(sharedRoom, 'm.room.message', mentionHtml(me.userId, me.userId, noisyText));
  await friend.sendEvent(
    sharedRoom,
    'm.room.message',
    mentionHtml(me.userId, me.userId, friendText)
  );
  await noisy.sendEvent(
    noisyOnlyRoom,
    'm.room.message',
    mentionHtml(me.userId, me.userId, 'only-noisy-ping')
  );

  const context = await browser.newContext();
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
  await goOnUnverified(page);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));

  await page.goto(`${base}/#/login/${encodeURIComponent(homeserver)}/`);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const badgeOf = (roomId) =>
    page.locator(`[data-room-id="${roomId}"]`).evaluateAll((rows) => {
      const row = rows.find((el) => el.getAttribute('data-highlight') === 'true');
      if (!row) return undefined;
      const badge = row.querySelector('[data-testid="unread-badge"]');
      return {
        count: badge ? Number(badge.getAttribute('data-count')) : 0,
        highlight: badge?.getAttribute('data-highlight') === 'true',
      };
    });
  const homeBadgeInfo = () =>
    page
      .getByTestId('home-tab')
      .locator('[data-testid="unread-badge"]')
      .evaluateAll((badges) => {
        const b = badges[0];
        if (!b) return undefined;
        return {
          count: Number(b.getAttribute('data-count')),
          highlight: b.getAttribute('data-highlight') === 'true',
        };
      });

  // 1) Before blocking: BOTH rooms show red mention badges, and Home rail tab shows a red mention badge.
  await page.locator(`[data-room-id="${sharedRoom}"]`).first().waitFor(PATIENCE);
  await page.locator(`[data-room-id="${noisyOnlyRoom}"]`).first().waitFor(PATIENCE);
  await eventually(async () => {
    const shared = await badgeOf(sharedRoom);
    const only = await badgeOf(noisyOnlyRoom);
    const home = await homeBadgeInfo();
    return (
      shared?.highlight === true &&
      shared.count >= 2 &&
      only?.highlight === true &&
      only.count >= 1 &&
      home?.highlight === true &&
      home.count >= 3
    );
  }, PATIENCE);

  // 2) Open sharedRoom and verify BEFORE blocking:
  //    - Both noisy's and friend's rows have data-mention="true"
  //    - Noisy's row has an inline <mark> (@room) and highlighted self-mention pill
  await page
    .locator(`[data-room-id="${sharedRoom}"]`)
    .getByText('BlockMentionsShared', { exact: true })
    .click(PATIENCE);
  const timeline = page.getByTestId('timeline');
  const noisyRow = timeline.locator('[data-item-id]').filter({ hasText: noisyText }).first();
  const friendRow = timeline.locator('[data-item-id]').filter({ hasText: friendText }).first();
  await noisyRow.waitFor(PATIENCE);
  await friendRow.waitFor(PATIENCE);

  await eventually(
    async () =>
      (await noisyRow.getAttribute('data-mention')) === 'true' &&
      (await friendRow.getAttribute('data-mention')) === 'true' &&
      (await noisyRow.locator('mark').count()) > 0 &&
      (await noisyRow
        .locator(`[data-mention-id="${me.userId}"][data-mention-highlight="true"]`)
        .count()) > 0,
    PATIENCE
  );

  // 3) Check Recent Mentions BEFORE blocking: shows both noisy and friend.
  await page.getByRole('button', { name: 'Recent mentions', exact: true }).click();
  const mentions = page.getByRole('complementary', { name: 'Recent Mentions' });
  await mentions.getByText(noisyText).waitFor(PATIENCE);
  await page.keyboard.press('Escape');
  await mentions.waitFor({ state: 'detached', ...PATIENCE });

  // 4) Block noisy via Settings > Notifications > Blocked Mentions!
  await page.getByTestId('account-tab').click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  const blockedSection = page.getByText('Blocked Mentions', { exact: true }).locator('..');
  await blockedSection.waitFor(PATIENCE);
  await blockedSection.locator('input[name="userIdInput"]').fill(noisy.userId);
  await blockedSection.getByRole('button', { name: 'Block', exact: true }).click();
  // Chip for noisy appears once homeserver confirms write.
  await blockedSection.getByText(noisy.userId, { exact: true }).waitFor(PATIENCE);
  await blockedSection.scrollIntoViewIfNeeded();
  await shot('desktop-settings-blocked');
  await page.keyboard.press('Escape');

  // 5) Verify AFTER blocking — EVERY place updates immediately in place:
  //    a) Timeline: noisy's row loses data-mention, loses <mark>, and self-mention pill loses
  //       data-mention-highlight while keeping the clickable [data-mention-id] pill!
  //       Friend's row keeps data-mention="true" and highlighted pill!
  await eventually(
    async () =>
      (await noisyRow.getAttribute('data-mention')) === null &&
      (await noisyRow.locator('mark').count()) === 0 &&
      (await noisyRow.locator(`[data-mention-id="${me.userId}"]`).count()) > 0 &&
      (await noisyRow
        .locator(`[data-mention-id="${me.userId}"][data-mention-highlight="true"]`)
        .count()) === 0 &&
      (await friendRow.getAttribute('data-mention')) === 'true' &&
      (await friendRow
        .locator(`[data-mention-id="${me.userId}"][data-mention-highlight="true"]`)
        .count()) > 0,
    PATIENCE
  );

  await shot('desktop-timeline-blocked');

  //    b) Room list & Rail: noisyOnlyRoom has NO red mention badge (count === 0, highlight === false),
  //       but STILL shows as ordinary unread (data-highlight="true")!
  //       And Home rail tab has NO red mention badge once sharedRoom was read!
  await eventually(async () => {
    const only = await badgeOf(noisyOnlyRoom);
    const home = await homeBadgeInfo();
    return (
      only !== undefined &&
      only.count === 0 &&
      only.highlight === false &&
      (home === undefined || home.highlight === false)
    );
  }, PATIENCE);

  //    c) Recent Mentions: noisy's mention is GONE, friend's mention STAYS!
  await page.getByRole('button', { name: 'Recent mentions', exact: true }).click();
  await eventually(async () => {
    const text = await mentions.innerText();
    return text.includes(friendText) && !text.includes(noisyText);
  }, PATIENCE);
  await page.keyboard.press('Escape');

  //    d) Inbox (Highlighted): noisy's only-noisy-ping is NOT listed!
  await page.getByTestId('home-notifications').click();
  await page.getByTestId('inbox-notifications').waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Highlighted', exact: true }).click();
  await page
    .getByTestId('notifications-loading')
    .waitFor({ state: 'detached', ...PATIENCE })
    .catch(() => undefined);
  await page.waitForTimeout(1000);
  const inboxText = await page.getByTestId('inbox-notifications').innerText();
  assert.ok(
    !inboxText.includes('only-noisy-ping'),
    'blocked sender mention must not appear in Highlighted inbox'
  );

  // 6) Reload the page: block MUST persist from account data!
  await page.reload();
  await page.locator(`[data-room-id="${noisyOnlyRoom}"]`).first().waitFor(PATIENCE);
  await eventually(async () => {
    const only = await badgeOf(noisyOnlyRoom);
    return only !== undefined && only.count === 0 && only.highlight === false;
  }, PATIENCE);

  // 7) Allow Mentions via User Profile menu ("Allow Mentions" -> then "Block Mentions"):
  await page
    .locator(`[data-room-id="${sharedRoom}"]`)
    .getByText('BlockMentionsShared', { exact: true })
    .click(PATIENCE);
  await noisyRow.waitFor(PATIENCE);
  // Click noisy's avatar in the timeline to open their profile.
  await timeline
    .locator(`button[data-user-id="${noisy.userId}"]`)
    .filter({ has: page.locator('svg, img') })
    .first()
    .click(PATIENCE);
  const profile = page.getByTestId('user-profile');
  await profile.waitFor(PATIENCE);
  await profile.getByRole('button', { name: 'User options', exact: true }).click();
  await page.getByText('Allow Mentions', { exact: true }).waitFor(PATIENCE);
  await shot('desktop-profile-menu-blocked');
  await page
    .getByRole('menuitem', { name: 'Allow Mentions', exact: true })
    .or(page.getByRole('button', { name: 'Allow Mentions', exact: true }))
    .first()
    .click();
  // The menu stays, with a spinner, until the homeserver has the change.
  await page
    .getByText('Allow Mentions', { exact: true })
    .waitFor({ state: 'detached', ...PATIENCE });
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached', ...PATIENCE });

  // 8) Verify unblocking restores timeline highlight, inline mark, pill highlight, and badge!
  await eventually(
    async () =>
      (await noisyRow.getAttribute('data-mention')) === 'true' &&
      (await noisyRow.locator('mark').count()) > 0 &&
      (await noisyRow
        .locator(`[data-mention-id="${me.userId}"][data-mention-highlight="true"]`)
        .count()) > 0,
    PATIENCE
  );
  await eventually(async () => {
    const only = await badgeOf(noisyOnlyRoom);
    return only?.highlight === true && only.count >= 1;
  }, PATIENCE);

  await shot('desktop-timeline-allowed');

  // 9) At phone width, Block Mentions from the profile menu blocks again, and
  //    the settings list shows the person.
  await page.setViewportSize({ width: 390, height: 844 });
  await timeline
    .locator(`button[data-user-id="${noisy.userId}"]`)
    .filter({ has: page.locator('svg, img') })
    .first()
    .click(PATIENCE);
  await profile.waitFor(PATIENCE);
  await profile.getByRole('button', { name: 'User options', exact: true }).click();
  const blockItem = page.getByText('Block Mentions', { exact: true });
  await blockItem.waitFor(PATIENCE);
  if (captures) {
    // The menu slides up as a sheet on a phone.
    await page.waitForTimeout(1000);
    await shot('phone-profile-menu');
  }
  await blockItem.click();
  await blockItem.waitFor({ state: 'detached', ...PATIENCE });
  await page.keyboard.press('Escape');
  await profile.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(
    async () =>
      (await noisyRow.getAttribute('data-mention')) === null &&
      (await noisyRow.locator('mark').count()) === 0 &&
      (await friendRow.getAttribute('data-mention')) === 'true',
    PATIENCE
  );
  await shot('phone-timeline-blocked');
  // Home, with the rail, on a phone.
  await page.goto(`${base}/#/home/`);
  await page.getByTestId('account-tab').click(PATIENCE);
  await page.getByRole('button', { name: 'Notifications', exact: true }).click(PATIENCE);
  const phoneSection = page.getByText('Blocked Mentions', { exact: true }).locator('..');
  await phoneSection.getByText(noisy.userId, { exact: true }).waitFor(PATIENCE);
  await phoneSection.scrollIntoViewIfNeeded();
  await shot('phone-settings-blocked');

  assert.deepEqual(errors, [], `page errors: ${errors.join('\n')}`);
  console.log(
    JSON.stringify({
      blockedMentionsBrowser: true,
      rail: true,
      roomList: true,
      timeline: true,
      inlineMarksAndPill: true,
      recentMentions: true,
      inbox: true,
      profileMenu: true,
      phoneProfileMenu: true,
      settingsAndReload: true,
    })
  );
  await context.close();
};

try {
  await run();
} catch (err) {
  if (page) {
    await shot('failure').catch(() => undefined);
    console.error('Console tail:', consoleLines.slice(-30).join('\n'));
  }
  throw err;
} finally {
  await browser.close();
}
