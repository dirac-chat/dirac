// What the timeline shows around messages, in the real app against a real
// homeserver: the room's beginning, the order of reactions, who has read a
// message, the people in those lists, and the messages a pin names. Needs
// three accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually } from './support/homeserver.mjs';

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

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);
  const other = await device(homeserver, accounts[2]);
  const nameOf = (account) => account.userId.slice(1).split(':')[0];
  await friend.put(`/profile/${encodeURIComponent(friend.userId)}/displayname`, {
    displayname: `Friend ${nameOf(friend)}`,
  });
  await other.put(`/profile/${encodeURIComponent(other.userId)}/displayname`, {
    displayname: `Other ${nameOf(other)}`,
  });

  const room = await me.createRoom({ name: 'Details', preset: 'public_chat' });
  await friend.join(room);
  await other.join(room);
  const first = await friend.send(room, 'first of three');
  const second = await friend.send(room, 'second of three');
  const third = await friend.send(room, 'third of three');

  // Two reactions: the one given first has fewer people behind it.
  const react = (account, key) =>
    account.sendEvent(room, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: first, key },
    });
  await react(friend, '👍');
  await react(friend, '🎉');
  await react(me, '🎉');
  // The others have read up to different messages. Other sends nothing after
  // that, since a reaction of theirs would count as reading that far.
  await friend.readUpTo(room, third);
  await other.readUpTo(room, second);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const profile = page.getByTestId('user-profile');
  // Closes the profile and the overlay under it, one Escape at a time.
  const dismiss = (overlay) =>
    eventually(async () => {
      const open = (await profile.count()) + (await overlay.count());
      if (open > 0) await page.keyboard.press('Escape');
      return open === 0;
    }, PATIENCE);
  // People in the list that is open over the room.
  const inList = (account) =>
    page.locator('#portalContainer').getByRole('button', {
      name: `${account === friend ? 'Friend' : 'Other'} ${nameOf(account)}`,
      exact: true,
    });
  const openMenu = async (row, item) => {
    await row.hover();
    await row.getByRole('button', { name: 'Message options' }).click();
    await page.getByRole('button', { name: item, exact: true }).click();
  };

  await page.locator(`[data-room-id="${room}"]`).getByText('Details', { exact: true }).click();
  const reacted = message('first of three');
  await reacted.waitFor(PATIENCE);

  // The room's beginning says who created it and when, and invites from there.
  await timeline.getByText(/^Created by @.+ on \d{1,2} \w+ \d{4} /).waitFor(PATIENCE);
  await timeline.getByRole('button', { name: 'Invite Member', exact: true }).click();
  const inviteInput = page.getByPlaceholder('@username:server');
  await inviteInput.waitFor(PATIENCE);
  // A click outside the dialog closes it.
  await page.mouse.click(4, 4);
  await inviteInput.waitFor({ state: 'detached', ...PATIENCE });

  // The reaction more people gave comes first.
  await reacted.locator('[data-reaction-key="🎉"]').getByText('2').waitFor(PATIENCE);
  const keys = await reacted
    .locator('[data-reaction-key]')
    .evaluateAll((chips) => chips.map((chip) => chip.getAttribute('data-reaction-key')));
  assert.deepEqual(keys, ['🎉', '👍']);

  // The list of reactions opens on that one too, and a person in it opens
  // their profile.
  await openMenu(reacted, 'View Reactions');
  const reactor = inList(friend);
  await reactor.waitFor(PATIENCE);
  await reactor.click();
  await profile.waitFor(PATIENCE);
  await dismiss(reactor);

  // A message was seen by everyone who read it or anything after it.
  await openMenu(reacted, 'Read Receipts');
  const seenBy = page.getByText('Seen by', { exact: true });
  await seenBy.waitFor(PATIENCE);
  const friendInList = inList(friend);
  await friendInList.waitFor(PATIENCE);
  await inList(other).waitFor(PATIENCE);
  await friendInList.click();
  await profile.waitFor(PATIENCE);
  await dismiss(seenBy);

  // The newest message only by who read that far.
  await openMenu(message('third of three'), 'Read Receipts');
  await inList(friend).waitFor(PATIENCE);
  assert.equal(await inList(other).count(), 0);
  await dismiss(seenBy);

  // A pin says which message it was about, and the preview shows it.
  await me.setState(room, 'm.room.pinned_events', '', { pinned: [second] });
  const pinPreview = timeline.locator(`button[data-event-id="${second}"]`);
  await pinPreview.getByText('second of three').waitFor(PATIENCE);
  await pinPreview.click();
  // The message it names is highlighted (class names are readable on the dev
  // server).
  await timeline
    .locator(`[data-message-id="${second}"][class*="highlight_true"]`)
    .waitFor(PATIENCE);

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  // The test homeserver is the app's only and default one.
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
  page.on('console', (line) => consoleLines.push(`${line.type()}: ${line.text()}`));
  try {
    await run(page);
  } catch (error) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      intro: true,
      reactionOrder: true,
      readers: true,
      profiles: true,
      pinPreviews: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
