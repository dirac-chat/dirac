// What the timeline shows around messages, in the real app against a real
// homeserver: the room's beginning, the order of reactions, who has read a
// message, the people in those lists, and the messages a pin names. Needs
// four accounts; see the README.

import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, png } from './support/homeserver.mjs';
import { inviteField } from './support/invitePeople.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 4) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and four DIRAC_TEST_ACCOUNTS are not set');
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
  const reader = await device(homeserver, accounts[3]);
  const nameOf = (account) => account.userId.slice(1).split(':')[0];
  const shown = new Map([
    [me, nameOf(me)],
    [friend, `Friend ${nameOf(friend)}`],
    [other, `Other ${nameOf(other)}`],
    [reader, `Reader ${nameOf(reader)}`],
  ]);
  await Promise.all(
    [friend, other, reader].map((account) =>
      account.put(`/profile/${encodeURIComponent(account.userId)}/displayname`, {
        displayname: shown.get(account),
      })
    )
  );

  const room = await me.createRoom({ name: 'Details', preset: 'public_chat' });
  await friend.join(room);
  await other.join(room);
  await reader.join(room);
  const first = await friend.send(room, 'first of three');

  // Three reactions: the one given first has fewer people behind it, and a
  // custom emoji comes with its shortcode. They come before the second and
  // third messages, so that nothing this account sent is after those: what
  // it read of them it read by its receipt.
  const react = (account, key, extra = {}) =>
    account.sendEvent(room, 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: first, key },
      ...extra,
    });
  const party = await me.upload(png(32, [200, 40, 160]));
  await react(friend, '👍');
  await react(friend, '🎉');
  await react(me, '🎉');
  await react(me, party, { shortcode: 'party' });
  const second = await friend.send(room, 'second of three');
  const third = await friend.send(room, 'third of three');
  // More than a view around the first message holds.
  let latest;
  for (let index = 1; index <= 80; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    latest = await friend.send(room, `filler ${index}`);
  }
  // Reader and this account read up to the newest message, and Other, below,
  // to the second. Neither Other nor Reader sends anything, as sending counts
  // as reading.
  await reader.readUpTo(room, latest);
  await me.readUpTo(room, latest);

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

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
  // A status may follow a name.
  const inList = (account) =>
    page.locator('#portalContainer').getByRole('button', { name: shown.get(account) });
  const seenBy = page.getByText('Seen by', { exact: true });
  // A row that moves under the pointer (while the timeline loads) closes the
  // menu again, and a click can land as the menu goes; then it is opened
  // anew, until what the item opens (`shows`) is there.
  const openMenu = (row, item, shows) =>
    eventually(
      async () => {
        try {
          await row.hover();
          await row.getByRole('button', { name: 'Message options' }).click({ timeout: 10_000 });
          await page.getByRole('button', { name: item, exact: true }).click({ timeout: 10_000 });
        } catch {
          await page.keyboard.press('Escape');
          return false;
        }
        if (!shows) return true;
        try {
          await shows.waitFor({ timeout: 10_000 });
          return true;
        } catch {
          console.log(`${item} showed nothing; opening it again`);
          await page.keyboard.press('Escape');
          return false;
        }
      },
      { timeout: 60_000 }
    );
  // Back to the newest messages, from a timeline around an event or from
  // further up.
  const toLatest = async () => {
    const jump = page.getByText('Jump to Latest');
    if (await jump.isVisible()) await jump.click();
    await timeline.evaluate((scroll) => {
      scroll.scrollTo({ top: scroll.scrollHeight });
    });
  };
  const linkTo = (eventId, roomId = room) =>
    `${base}/#/home/${encodeURIComponent(roomId)}/${
      eventId ? `${encodeURIComponent(eventId)}/` : ''
    }`;

  await page.locator(`[data-room-id="${room}"]`).getByText('Details', { exact: true }).click();
  await message('filler 80').waitFor(PATIENCE);
  // Synapse's sliding sync starts with the receipts on the events it sends
  // along only; this one arrives while the app runs.
  await other.readUpTo(room, second);
  // Back to the room's beginning, so that the app holds all of it.
  const intro = timeline.getByRole('button', { name: 'Invite Member', exact: true });
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return (await intro.count()) > 0;
    },
    { timeout: 90_000, every: 400 }
  );

  // The room's beginning says who created it and when, and invites from there.
  const creator =
    (await me.get(`/profile/${encodeURIComponent(me.userId)}`).catch(() => ({}))).displayname ??
    nameOf(me);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The day the room was made, as this browser writes it, so that a run
  // around midnight still agrees.
  const made = (await me.get(`/rooms/${encodeURIComponent(room)}/messages?dir=f&limit=1`)).chunk[0]
    .origin_server_ts;
  const madeOn = await page.evaluate((ts) => {
    const day = new Date(ts);
    return `${day.getDate()} ${day.toLocaleString('en-US', {
      month: 'short',
    })} ${day.getFullYear()}`;
  }, made);
  await timeline
    .getByText(new RegExp(`^Created by @${escape(creator)} on ${madeOn} \\d{1,2}:\\d{2}`))
    .waitFor(PATIENCE);
  await intro.click();
  const inviteInput = inviteField(page);
  await inviteInput.waitFor(PATIENCE);
  // A click outside the dialog closes it.
  await page.mouse.click(4, 4);
  await inviteInput.waitFor({ state: 'detached', ...PATIENCE });

  const reacted = message('first of three');
  await reacted.waitFor(PATIENCE);

  // The reaction more people gave comes first.
  await reacted.locator('[data-reaction-key="🎉"]').getByText('2').waitFor(PATIENCE);
  const keys = await reacted
    .locator('[data-reaction-key]')
    .evaluateAll((chips) => chips.map((chip) => chip.getAttribute('data-reaction-key')));
  // Equal counts in the order they reached that count: 👍 was given first.
  assert.deepEqual(keys, ['🎉', '👍', party]);
  // A custom emoji is named by the shortcode it was sent with.
  await reacted.locator(`[data-reaction-key="${party}"] img[alt="party"]`).waitFor(PATIENCE);

  // The list of reactions opens on that one too, with who gave it; another
  // tab has only who gave that one, the custom emoji is named by its
  // shortcode, and a person in the list opens their profile.
  await openMenu(reacted, 'View Reactions');
  // It opens on the first reaction the message shows.
  await page.getByText('Reacted with :tada:', { exact: true }).waitFor(PATIENCE);
  await inList(me).waitFor(PATIENCE);
  await inList(friend).waitFor(PATIENCE);
  const tabs = page.locator('#portalContainer button[aria-selected]');
  await tabs.filter({ hasText: '👍' }).click();
  await page.getByText('Reacted with :thumbsup:', { exact: true }).waitFor(PATIENCE);
  await inList(friend).waitFor(PATIENCE);
  assert.equal(await inList(me).count(), 0);
  await tabs.filter({ hasNotText: /🎉|👍/ }).click();
  await page.getByText('Reacted with :party:', { exact: true }).waitFor(PATIENCE);
  await inList(me).waitFor(PATIENCE);
  assert.equal(await inList(friend).count(), 0);
  await tabs.filter({ hasText: '👍' }).click();
  const reactor = inList(friend);
  await reactor.click();
  await profile.waitFor(PATIENCE);
  await dismiss(reactor);

  // Opened from a link, the first message was seen by everyone who read it
  // or anything after it, far below what the view around it holds, this
  // account included.
  await page.goto(linkTo(first));
  await message('first of three').waitFor(PATIENCE);
  await openMenu(message('first of three'), 'Read Receipts', seenBy);
  await Promise.all(
    [me, friend, other, reader].map((account) => inList(account).waitFor(PATIENCE))
  );
  await inList(reader).click();
  await profile.waitFor(PATIENCE);
  await dismiss(seenBy);

  // The third message only by who read that far: Other's receipt, seen
  // above, is before it.
  await page.goto(linkTo(third));
  await message('third of three').waitFor(PATIENCE);
  await openMenu(message('third of three'), 'Read Receipts', seenBy);
  await Promise.all([me, friend, reader].map((account) => inList(account).waitFor(PATIENCE)));
  assert.equal(await inList(other).count(), 0);
  await dismiss(seenBy);

  // A pin says which message it was about, and the preview shows it.
  await page.goto(linkTo());
  await message('filler 80').waitFor(PATIENCE);
  await me.setState(room, 'm.room.pinned_events', '', { pinned: [second] });
  const pinPreview = timeline.locator(`button[data-event-id="${second}"]`);
  await pinPreview.getByText('second of three').waitFor(PATIENCE);
  // Unpinning names it too.
  await me.setState(room, 'm.room.pinned_events', '', { pinned: [] });
  await message('unpinned a message')
    .locator(`button[data-event-id="${second}"]`)
    .getByText('second of three')
    .waitFor(PATIENCE);
  await pinPreview.first().click();
  // The message it names is highlighted (class names are readable on the dev
  // server).
  await timeline
    .locator(`[data-message-id="${second}"][class*="highlight_true"]`)
    .waitFor(PATIENCE);

  // In a thread, a reply was seen by whoever read the thread that far: their
  // receipts in the thread count. It starts from the latest messages.
  await page.goto(linkTo());
  await toLatest();
  const root = await friend.send(room, 'a thread starts here');
  const replyInThread = (body) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: root,
        is_falling_back: true,
        'm.in_reply_to': { event_id: root },
      },
    });
  const firstReply = await replyInThread('first reply');
  const secondReply = await replyInThread('second reply');
  const readInThread = (account, eventId) =>
    account.post(
      `/rooms/${encodeURIComponent(room)}/receipt/m.read/${encodeURIComponent(eventId)}`,
      { thread_id: root }
    );
  await readInThread(other, firstReply);
  await readInThread(reader, secondReply);
  const threadChip = timeline.locator(`[data-thread-root="${root}"]`);
  await threadChip.getByText('2 replies').waitFor(PATIENCE);
  await threadChip.click();
  await page.getByTestId('thread-header').waitFor(PATIENCE);
  await message('first reply').waitFor(PATIENCE);
  await openMenu(message('first reply'), 'Read Receipts', seenBy);
  await Promise.all([friend, other, reader].map((account) => inList(account).waitFor(PATIENCE)));
  await dismiss(seenBy);
  await openMenu(message('second reply'), 'Read Receipts', seenBy);
  await Promise.all([friend, reader].map((account) => inList(account).waitFor(PATIENCE)));
  assert.equal(await inList(other).count(), 0);
  await dismiss(seenBy);

  // A reaction in the thread is reading in the thread, not in the room.
  await other.sendEvent(room, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: secondReply, key: '👀' },
  });
  await message('second reply').locator('[data-reaction-key="👀"]').waitFor(PATIENCE);

  // A plain link opens a reply where it is, and its readers are still the
  // thread's.
  await page.goto(linkTo(firstReply));
  await message('first reply').waitFor(PATIENCE);
  // Nothing is older than the thread's first message, and the timeline stops
  // looking for more.
  await message('a thread starts here').waitFor(PATIENCE);
  await timeline.locator('[data-older-placeholders]').waitFor({ ...PATIENCE, state: 'detached' });
  // The live timeline keeps the reply in its thread: the timeline around it
  // stays while the reply is on screen, though it ends at the newest message.
  await page.waitForTimeout(1000);
  assert.equal(
    await page.locator('[data-timeline-live]').count(),
    0,
    'the timeline around a linked thread reply gave way to the live one'
  );
  assert.ok(await message('first reply').isVisible(), 'the linked thread reply left the screen');
  await openMenu(message('first reply'), 'Read Receipts', seenBy);
  try {
    await Promise.all([friend, other, reader].map((account) => inList(account).waitFor(PATIENCE)));
  } catch (error) {
    console.log(
      'Read Receipts showed:',
      (await page.locator('#portalContainer').innerText()).replace(/\n+/g, ' / ')
    );
    console.log('at', page.url());
    throw error;
  }
  await dismiss(seenBy);

  // In the room, the thread's root was read by none of those who read in
  // the thread only, Other's reaction there included. Continuwuity keeps one
  // receipt per user, so there a read in a thread replaces the one in the
  // room, and what the room shows afterwards is up to it.
  const keepsThreads = !me.server.startsWith('continuwuity');
  await page.goto(linkTo());
  await message('a thread starts here').waitFor(PATIENCE);
  await openMenu(message('a thread starts here'), 'Read Receipts', seenBy);
  await inList(friend).waitFor(PATIENCE);
  if (keepsThreads) {
    assert.equal(await inList(other).count(), 0);
    assert.equal(await inList(reader).count(), 0);
  }
  // A receipt without a thread on a reply counts in the room, and the open
  // list takes it in.
  await reader.readUpTo(room, secondReply);
  await inList(reader).waitFor(PATIENCE);
  await dismiss(seenBy);
  // Reading in the thread left Other's place in the room where it was, also
  // for an app that starts anew and has it from its store. As in 1.9.x, the
  // list counts what the room's live timeline holds, so that is scrolled back
  // to the message first.
  await page.reload();
  await timeline.locator('[data-message-id]').first().waitFor(PATIENCE);
  await toLatest();
  const secondRow = message('second of three').filter({
    hasNot: page.locator('[data-event-preview]'),
  });
  await eventually(
    async () => {
      if (await secondRow.isVisible()) return true;
      await timeline.evaluate((scroll) => {
        scroll.scrollTo({ top: 0 });
      });
      return false;
    },
    { timeout: 120_000, every: 1000 }
  );
  await openMenu(secondRow, 'Read Receipts', seenBy);
  await inList(keepsThreads ? other : friend).waitFor(PATIENCE);
  await dismiss(seenBy);

  // A pin's preview follows the message: an edit shows, and so does its
  // deletion. The pin's row arrives with the latest messages.
  await toLatest();
  await message('a thread starts here').waitFor(PATIENCE);
  await me.setState(room, 'm.room.pinned_events', '', { pinned: [third] });
  const thirdPreview = timeline.locator(`button[data-event-id="${third}"]`).first();
  await thirdPreview.getByText('third of three').waitFor(PATIENCE);
  await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: '* third, edited',
    'm.new_content': { msgtype: 'm.text', body: 'third, edited' },
    'm.relates_to': { rel_type: 'm.replace', event_id: third },
  });
  await thirdPreview.getByText('third, edited').waitFor(PATIENCE);
  await friend.put(
    `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(
      second
    )}/p1-redact-${Date.now()}`,
    {}
  );
  await pinPreview.first().getByText('Message deleted').waitFor(PATIENCE);

  // In another room this account has read nothing of yet, the list follows
  // it reading on another device while the list is open.
  const far = await friend.createRoom({ name: 'Far', preset: 'public_chat' });
  await me.join(far);
  await other.join(far);
  await reader.join(far);
  // Leave enough history on both sides to center the linked message.
  for (let index = 1; index <= 24; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(far, `earlier filler ${index}`);
  }
  const old = await friend.send(far, 'long ago');
  const belowOld = await friend.send(far, 'below the linked message');
  let farLatest;
  for (let index = 2; index <= 24; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    farLatest = await friend.send(far, `far filler ${index}`);
  }
  await reader.readUpTo(far, farLatest);
  const viewport = await timeline.boundingBox();
  assert.ok(viewport);
  const pointer = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2 };
  await page.mouse.move(pointer.x, pointer.y);
  // Reproduce a browser that updates CSS hover after scrolling without
  // delivering a pointer enter to React. Keep the pointer still as we jump.
  const suppressEnter = await page.evaluateHandle(
    (eventIds) => {
      const controller = new AbortController();
      // React can synthesize an enter from both sides of a pointer transition.
      const suppress = (event) => {
        const entered = event.type.endsWith('over') ? event.target : event.relatedTarget;
        if (
          entered instanceof Element &&
          eventIds.includes(entered.closest('[data-message-id]')?.getAttribute('data-message-id'))
        ) {
          event.stopPropagation();
        }
      };
      for (const type of ['pointerover', 'pointerout', 'mouseover', 'mouseout']) {
        document.addEventListener(type, suppress, { capture: true, signal: controller.signal });
      }
      return controller;
    },
    [old, belowOld]
  );
  await page.goto(linkTo(old, far));
  const linked = message('long ago');
  await timeline
    .locator('[data-message-id]:hover')
    .filter({ hasText: 'long ago' })
    .waitFor(PATIENCE);
  await linked.getByRole('button', { name: 'Message options' }).waitFor({ timeout: 10_000 });

  // Scroll a regular, untouched message under that same stationary pointer.
  const below = timeline.locator(`[data-message-id="${belowOld}"]`);
  const belowBox = await below.boundingBox();
  assert.ok(belowBox);
  assert.equal(await below.locator('button[aria-label="Message options"]').count(), 0);
  await timeline.evaluate((scroll, distance) => {
    scroll.scrollBy({ top: distance, behavior: 'instant' });
  }, belowBox.y + belowBox.height / 2 - pointer.y);
  await timeline.locator(`[data-message-id="${belowOld}"]:hover`).waitFor(PATIENCE);
  await below.getByRole('button', { name: 'Message options' }).waitFor({ timeout: 10_000 });

  await suppressEnter.evaluate((controller) => controller.abort());
  await openMenu(linked, 'Read Receipts', seenBy);
  await Promise.all([friend, reader].map((account) => inList(account).waitFor(PATIENCE)));
  assert.equal(await inList(me).count(), 0);
  await me.readUpTo(far, farLatest);
  await inList(me).waitFor(PATIENCE);
  await dismiss(seenBy);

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
      threadReaders: true,
      farReaders: true,
      previewsFollow: true,
      profiles: true,
      pinPreviews: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
