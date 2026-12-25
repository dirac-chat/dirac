// Drives the inbox's list of notifications in the real app against a real
// homeserver: the unread messages the homeserver notified about, as this
// device's rules list them, their actions and context, paging, and opening
// one in its room or thread. It needs what the
// `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from 'playwright-core';
import { device, eventually, goOnUnverified } from './support/homeserver.mjs';
import { matrixProxy } from './support/matrixProxy.mjs';
import { installSwitchControls } from './support/switchControls.mjs';
import { watchKeptShown } from './support/keptShown.mjs';
import { addAccount, openAccount } from './support/accounts.mjs';
import { touchesIn } from './support/touch.mjs';

/**
 * Home's notifications, from the Notifications row of Home's list. Home is
 * opened from the rail only when its list is not on screen: Home resumes
 * where it was, and opening a room there would read what the test wants
 * unread.
 */
const openHomeNotifications = async (tab) => {
  const row = tab.getByTestId('home-notifications');
  if (!(await row.isVisible())) await tab.getByTestId('home-tab').click();
  await row.click();
};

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
let syncGate;
let coldParentPath;
let parentRequests = 0;
const pageRequests = [];
const proxy = await matrixProxy(
  homeserver,
  (method, url) => {
    if (method !== 'GET') return undefined;
    // The parent alone, or its context, which is asked for when the
    // homeserver refuses it alone (as the room does).
    const path = decodeURIComponent(url.pathname);
    if (
      coldParentPath &&
      (path.endsWith(coldParentPath) ||
        path.endsWith(coldParentPath.replace('/event/', '/context/')))
    ) {
      parentRequests += 1;
      if (parentRequests === 1) {
        return { status: 404, body: { errcode: 'M_NOT_FOUND', error: 'Try again shortly' } };
      }
    }
    if (!listNotifications || url.pathname !== '/_matrix/client/v3/notifications') return undefined;
    const from = url.searchParams.get('from') ?? '';
    // The unread counts read the list once after a start, a hundred rows.
    if (url.searchParams.get('limit') !== '100') pageRequests.push(from);
    return listNotifications(from);
  },
  (_method, url) => (url.pathname.endsWith('/sync') ? syncGate : undefined)
);

const pauseSync = () => {
  let resume = () => {};
  syncGate = new Promise((resolve) => {
    resume = () => {
      syncGate = undefined;
      resolve(undefined);
    };
  });
  return resume;
};

// A room's row in the Home list; the notifications beside it name the room too.
const navRow = (page, roomId) =>
  page.getByTestId('home-room-list').locator(`[data-room-id="${roomId}"]`);
const roomGroup = (list, roomId) =>
  list.locator(`[data-testid="search-result-group"][data-room-id="${roomId}"]`).first();

const readMarker = (me, roomId) =>
  me
    .get(
      `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
        roomId
      )}/account_data/m.fully_read`
    )
    .catch(() => undefined);

const checkGroupActions = async (me, friend) => {
  const room = await friend.createRoom({ name: 'Ferry updates', preset: 'public_chat' });
  const notify = (body, relation = undefined) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
      ...(relation && { 'm.relates_to': relation }),
    });

  await me.join(room);
  const thread = await friend.send(room, 'Which boat are we taking?');
  const older = await notify('The oldest ferry update');
  // The first page is one group taller than the viewport.
  let latestMain;
  for (let i = 0; i < 12; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    latestMain = await notify(`Ferry update ${i + 1}`);
  }
  const mainTail = await friend.send(room, 'Boarding has started');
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
  let lastCursor = 'older';
  listNotifications = async (from) => {
    const mainRead = (await readMarker(me, room))?.event_id === mainTail;
    return {
      body: {
        next_token: from ? lastCursor : 'older',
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
  await navRow(page, room).waitFor(PATIENCE);
  // Start with an empty query cache so a refresh cannot replay pages from
  // the earlier check of the homeserver's own notifications list.
  await page.reload();
  await navRow(page, room).waitFor(PATIENCE);
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const group = roomGroup(list, room);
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
  // The next page is read as the end of the list comes near.
  const filter = list.getByRole('group', { name: 'Which messages' });
  const top = page.getByRole('button', { name: 'Scroll to Top' });
  const toEnd = async () => {
    const { width, height } = page.viewportSize() ?? { width: 1280, height: 720 };
    await page.mouse.move(width - 200, height / 2);
    await page.mouse.wheel(0, 10_000);
  };
  const toTop = async () => {
    await top.click();
    await top.waitFor({ state: 'hidden', ...PATIENCE });
    assert.ok(await filter.evaluate((element) => element.getBoundingClientRect().top >= 0));
  };
  await toEnd();
  await eventually(() => pageRequests.includes('older'), PATIENCE);
  await row(older).waitFor(PATIENCE);
  // The repeated token is used once. A different filter starts its own
  // list and stops when the second page returns an empty token.
  assert.deepEqual(pageRequests, ['', 'older']);
  await toTop();
  lastCursor = '';
  await list.getByRole('button', { name: 'Mentions', exact: true }).click();
  await eventually(() => pageRequests.length >= 3, PATIENCE);
  await row(latestMain).waitFor(PATIENCE);
  await toEnd();
  await eventually(() => pageRequests.length >= 4, PATIENCE);
  await row(older).waitFor(PATIENCE);
  await toTop();

  assert.deepEqual(pageRequests, ['', 'older', '', 'older']);

  const checkQuotedRoot = async (button) => {
    await button.click();
    await page
      .getByTestId('room-title')
      .getByText('Ferry updates', { exact: true })
      .waitFor(PATIENCE);
    const [path, query] = new URL(page.url()).hash.split('?');
    assert.ok(decodeURIComponent(path).includes(thread));
    assert.equal(new URLSearchParams(query).has('thread'), false);
    await page.getByTestId('thread-header').waitFor({ state: 'hidden', ...PATIENCE });
    await openHomeNotifications(page);
    await list.waitFor(PATIENCE);
  };
  await checkQuotedRoot(row(reply).getByRole('button', { name: 'Thread', exact: true }));
  await checkQuotedRoot(row(reply).getByRole('button', { name: /Which boat are we taking/ }));

  await group.getByRole('button', { name: /^Mark as read/ }).click();
  await eventually(async () => (await readMarker(me, room))?.event_id === mainTail, PATIENCE);
  await row(latestMain).waitFor({ state: 'detached', ...PATIENCE });
  await row(reply).getByText('The blue boat', { exact: true }).click();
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

const checkColdQuote = async (me, friend) => {
  const room = await friend.createRoom({
    name: 'Ferry notices',
    preset: 'public_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  const withheldSession = {
    algorithm: 'm.megolm.v1.aes-sha2',
    sender_key: Buffer.alloc(32, 1).toString('base64url'),
    session_id: Buffer.alloc(32, 2).toString('base64url'),
  };
  // A parseable Megolm envelope with a dummy body, MAC, and signature.
  // The missing session is checked before the payload could be decrypted.
  const ciphertext = Buffer.concat([Buffer.from([3, 8, 0, 18, 16]), Buffer.alloc(16 + 8 + 64)])
    .toString('base64')
    .replace(/=+$/, '');
  const withheld = await friend.sendEvent(room, 'm.room.encrypted', {
    ...withheldSession,
    device_id: friend.deviceId,
    ciphertext,
  });
  // Put the parent behind the initial sync window before this device joins.
  const { event_id: stateParent } = await friend.setState(room, 'org.example.dock', '', {
    body: 'The old dock is closed',
  });
  await friend.setState(room, 'org.example.dock', '', { body: 'The new dock is open' });
  for (let i = 0; i < 64; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await friend.send(room, `Dock log ${i + 1}`);
  }
  await me.join(room);
  await page.getByTestId('home-tab').click();
  await navRow(page, room).waitFor(PATIENCE);

  const browserDevice = (await me.get('/devices')).devices.find(
    (entry) => entry.device_id !== me.deviceId
  );
  assert.ok(browserDevice);
  await friend.put('/sendToDevice/m.room_key.withheld/ferry-key', {
    messages: {
      [me.userId]: {
        [browserDevice.device_id]: {
          ...withheldSession,
          room_id: room,
          code: 'm.unverified',
          reason: 'Unverified device',
          from_device: friend.deviceId,
        },
      },
    },
  });
  await delay(500);

  try {
    coldParentPath = `/rooms/${room}/event/${stateParent}`;
    const reply = await friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body: 'We will use the west dock',
      'm.mentions': { user_ids: [me.userId] },
      'm.relates_to': { 'm.in_reply_to': { event_id: stateParent } },
    });
    const withheldReply = await friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Can you resend the boarding details?',
      'm.mentions': { user_ids: [me.userId] },
      'm.relates_to': { 'm.in_reply_to': { event_id: withheld } },
    });
    const events = (await friend.latest(room)).filter((candidate) =>
      [reply, withheldReply].includes(candidate.event_id)
    );
    assert.equal(events.length, 2);
    listNotifications = () => ({
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: false,
        })),
      },
    });

    await openHomeNotifications(page);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const group = roomGroup(page.getByTestId('inbox-notifications'), room);
    await group.getByRole('button', { name: /The old dock is closed/ }).waitFor(PATIENCE);
    assert.ok(parentRequests >= 2, `Expected a retried parent request, got ${parentRequests}`);
    await group
      .getByRole('button', {
        name: /The sender withheld the key because this device isn’t verified/,
      })
      .waitFor(PATIENCE);
  } finally {
    coldParentPath = undefined;
  }
};

const markedUnread = (me, roomId) =>
  me
    .get(
      `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
        roomId
      )}/account_data/m.marked_unread`
    )
    .catch(() => undefined);

// Mark as read for a group marks the room's own timeline read, as v1.9.3
// did: a reaction to a newer thread reply belongs to the thread, so the
// markers land on the room's own latest event and the reply stays unread.
// A manual unread mark set on another device stays.
// `skipped`: the messages come in one sync, which brings the newest only, so
// the device holds neither the message notified nor the one read up to; and
// the message goes before a sync brings the read back.
const checkReadScope = async (me, friend, skipped) => {
  const room = await friend.createRoom({ name: 'Ferry tickets', preset: 'public_chat' });
  await me.join(room);
  // Nothing comes until the sync is resumed: the one on its way is ended
  // first, by a change of the account's own.
  const holdSync = async () => {
    const resume = pauseSync();
    await me.put(`/user/${encodeURIComponent(me.userId)}/account_data/org.example.wake`, {
      at: Date.now(),
    });
    await delay(1000);
    return resume;
  };
  let resume;
  if (skipped) {
    await page.getByTestId('home-tab').click();
    await navRow(page, room).waitFor(PATIENCE);
    resume = await holdSync();
  }
  const notify = (body, relation = undefined) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
      ...(relation && { 'm.relates_to': relation }),
    });
  const root = await friend.send(room, 'Who has the tickets?');
  const notified = await notify('Tickets are on sale');
  const later = await friend.send(room, 'The office closes at noon');
  const reply = await notify('I have two', {
    rel_type: 'm.thread',
    event_id: root,
    is_falling_back: true,
    'm.in_reply_to': { event_id: root },
  });
  if (skipped) {
    resume();
    await navRow(page, room).getByText(/^\d+$/).waitFor(PATIENCE);
  }
  const reaction = await friend.sendEvent(room, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: reply, key: '👍' },
  });
  await me.put(
    `/user/${encodeURIComponent(me.userId)}/rooms/${encodeURIComponent(
      room
    )}/account_data/m.marked_unread`,
    { unread: true }
  );
  const events = (await friend.latest(room, 10)).filter((event) =>
    [notified, reply].includes(event.event_id)
  );
  assert.equal(events.length, 2);
  listNotifications = () => ({
    body: {
      notifications: events.map((event) => ({
        room_id: room,
        ts: event.origin_server_ts,
        event,
        read: false,
      })),
    },
  });

  await page.getByTestId('home-tab').click();
  await navRow(page, room).waitFor(PATIENCE);
  // Let the device sync the reaction before the group is read.
  await delay(2000);
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await page.getByRole('button', { name: 'Refresh' }).click();
  const group = roomGroup(list, room);
  const row = (id) => group.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  await row(notified).waitFor(PATIENCE);
  await row(reply).waitFor(PATIENCE);

  const before = (await readMarker(me, room))?.event_id;
  if (skipped) resume = await holdSync();
  await group.getByRole('button', { name: /^Mark as read/ }).click();
  await eventually(async () => (await readMarker(me, room))?.event_id !== before, PATIENCE);
  const marker = (await readMarker(me, room))?.event_id;
  assert.equal(marker, later, `marker on ${marker}, not the room's own ${later} (${reaction})`);
  await row(notified).waitFor({ state: 'detached', ...PATIENCE });
  if (skipped) resume();
  // The thread reply is still unread, and the mark set elsewhere stays.
  await delay(1500);
  assert.equal(await row(notified).count(), 0);
  assert.equal(await row(reply).count(), 1);
  assert.equal((await markedUnread(me, room))?.unread, true);
};

// A quoted message is read as the homeserver has it now: an edit and a
// deletion this device has not synced yet show, where its own copies
// predate them.
const checkFreshQuote = async (me, friend) => {
  const room = await friend.createRoom({ name: 'Ferry timetable', preset: 'public_chat' });
  await me.join(room);
  const notify = (body, relation = undefined) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
      ...(relation && { 'm.relates_to': relation }),
    });
  // Keep the notification quotes unmounted while the device syncs the replies.
  // The Home rail button can reopen the Notifications view it last showed.
  const list = page.getByTestId('inbox-notifications');
  await page.getByTestId('home-invites').click();
  await list.waitFor({ state: 'detached', ...PATIENCE });
  const nav = navRow(page, room);
  await nav.waitFor(PATIENCE);
  // One at a time: of several that fall between two syncs, a sync brings the
  // newest only, and the edit and the deletion need all four held here.
  const messages = [];
  const say = async (body, repliedTo = undefined) => {
    messages.push(await notify(body, repliedTo && { 'm.in_reply_to': { event_id: repliedTo } }));
    await nav.getByText(`${messages.length}`, { exact: true }).waitFor(PATIENCE);
  };
  await say('Departures at nine');
  await say('Departures from pier four');
  const [edited, deleted] = messages;
  await say('Ten works for me', edited);
  await say('Which pier then?', deleted);
  const replies = messages.slice(2);

  // The edit and the deletion do not reach it.
  const resumeSync = pauseSync();
  try {
    await friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body: '* Departures at ten',
      'm.new_content': { msgtype: 'm.text', body: 'Departures at ten' },
      'm.relates_to': { rel_type: 'm.replace', event_id: edited },
    });
    await friend.put(
      `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(
        deleted
      )}/fresh-${Date.now()}`,
      {}
    );
    const events = (await friend.latest(room, 10)).filter((event) =>
      replies.includes(event.event_id)
    );
    assert.equal(events.length, 2);
    listNotifications = () => ({
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: false,
        })),
      },
    });
    await openHomeNotifications(page);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const group = roomGroup(list, room);
    const row = (id) => group.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
    await row(replies[0])
      .getByRole('button', { name: /Departures at ten/ })
      .waitFor(PATIENCE);
    assert.equal(await row(replies[0]).getByText('Departures at nine').count(), 0);
    await row(replies[1])
      .getByText('This message has been deleted', { exact: false })
      .waitFor(PATIENCE);
    assert.equal(await row(replies[1]).getByText('Departures from pier four').count(), 0);
  } finally {
    resumeSync();
  }
};

const checkLocalReceipts = async (me, friend) => {
  listNotifications = () => ({
    status: 404,
    body: { errcode: 'M_UNRECOGNIZED', error: 'This server does not list notifications' },
  });
  const room = await friend.createRoom({
    name: 'Local ferry dispatch',
    preset: 'public_chat',
  });
  await me.join(room);
  await page.getByTestId('home-tab').click();
  const nav = navRow(page, room);
  await nav.waitFor(PATIENCE);
  const notify = (body) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
    });

  const first = await notify('A local notification before a delayed sync');
  await nav.getByText('1', { exact: true }).waitFor(PATIENCE);
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await page.getByRole('button', { name: 'Refresh' }).click();
  await list.getByText('does not keep a list of notifications').waitFor(PATIENCE);
  const group = roomGroup(list, room);
  await group.getByText('A local notification before a delayed sync').waitFor(PATIENCE);

  const resumeSync = pauseSync();
  const markRead = group.getByRole('button', { name: /^Mark as read/ });
  try {
    await markRead.click();
    await eventually(async () => (await readMarker(me, room))?.event_id === first, PATIENCE);
    // Read here as the user asks: the group goes with no sync to bring the
    // receipt back, and the syncs that follow do not bring it back.
    await group.waitFor({ state: 'detached', timeout: 5_000 });
  } finally {
    resumeSync();
  }
  await delay(2000);
  assert.equal(await group.count(), 0);

  // While the inbox stays open, a message arrives and another device reads
  // it. Both changes are visible through the room stream on this server.
  const second = await notify('A local notification read on another device');
  await group.getByText('A local notification read on another device').waitFor(PATIENCE);
  await me.readUpTo(room, second);
  await group.waitFor({ state: 'detached', ...PATIENCE });
};

/**
 * Someone the account shares a room with, whose membership there this
 * device never loaded, invites it: the invitation stands among those from
 * people the account knows, from the homeserver's lookup of the rooms the
 * two share. A homeserver that offers no lookup leaves what the device
 * holds, which may or may not have the neighbor's membership: the row
 * stands there or among the others.
 */
const checkSharedInviter = async (me, neighbor, friend) => {
  const { unstable_features: features = {} } = await (
    await fetch(`${homeserver}/_matrix/client/versions`)
  ).json();
  const offered =
    features['uk.half-shot.msc2666.query_mutual_rooms.stable'] === true ||
    features['uk.half-shot.msc2666.query_mutual_rooms'] === true;
  await neighbor.createRoom({ name: 'Boathouse', preset: 'private_chat', invite: [me.userId] });

  // The inbox, through the app's own navigation, once the invitation has
  // come: its count shows on the Invites item.
  await openHomeNotifications(page);
  const invitesItem = page.getByText('Invites', { exact: true }).first();
  await invitesItem.waitFor(PATIENCE);
  await invitesItem.click();
  const known = page
    .getByRole('region', { name: 'From people you know' })
    .getByText('Boathouse', { exact: true });
  await (offered ? known : page.getByText('Boathouse', { exact: true })).waitFor(PATIENCE);

  // New invites, one from a sender the page has not looked up, are filed on
  // their own: the row shown stays on screen while they are.
  const stopWatching = await watchKeptShown(page, { shownText: ['Boathouse'] });
  await neighbor.createRoom({ name: 'Signal tower', preset: 'private_chat', invite: [me.userId] });
  await friend.createRoom({ name: 'Lantern room', preset: 'private_chat', invite: [me.userId] });
  await page.getByText('Signal tower', { exact: true }).waitFor(PATIENCE);
  await page.locator('[data-waiting]').waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForTimeout(3000);
  const watched = await stopWatching();
  assert.deepEqual(watched.broken, [], `the invites left the screen (${watched.checks} checks)`);
};

// Opening the notifications says "No new notifications" only once that is the
// answer: while this device's own rows and the check of the homeserver's
// rows are still on their way, the loading cards stand in. While a new
// count is looked at, the page keeps what it showed until the new row is
// there.
const checkNoEmptyFlash = async (me, friend) => {
  const room = await friend.createRoom({ name: 'Lighthouse', preset: 'public_chat' });
  await me.join(room);
  const notify = (body) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
    });
  const first = await notify('The lamp needs a new bulb');
  const read = new Set();
  // The homeserver's list, the same on every homeserver: this room's
  // mentions, read once the test has read them.
  listNotifications = async (from) => {
    if (from) return { body: { notifications: [] } };
    const events = (await friend.latest(room, 20)).filter((event) =>
      event.content?.['m.mentions']?.user_ids?.includes(me.userId)
    );
    return {
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: read.has(event.event_id),
        })),
      },
    };
  };

  // The controls that hold a command at the worker are put in by a reload,
  // which also starts the notifications from an empty cache.
  await page.context().addInitScript(installSwitchControls);
  await page.getByTestId('home-tab').click();
  await page.reload();
  await navRow(page, room).waitFor(PATIENCE);

  const watch = () =>
    page.evaluate(() => {
      const frames = [];
      Reflect.set(window, 'emptyFlashFrames', frames);
      const tick = () => {
        const list = document.querySelector('[data-testid="inbox-notifications"]');
        if (list && Reflect.get(window, 'emptyFlashFrames') === frames) {
          frames.push({
            empty: list.textContent.includes('No new notifications'),
            loading: !!list.querySelector('[data-testid="notifications-loading"]'),
            rows: list.querySelectorAll('[data-testid="search-result"]').length,
            target: !!list.querySelector(
              `[data-event-id="${Reflect.get(window, 'emptyFlashTarget')}"]`
            ),
          });
        }
        if (Reflect.get(window, 'emptyFlashFrames') === frames) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  const frames = () => page.evaluate(() => Reflect.get(window, 'emptyFlashFrames'));
  const letter = (f) => {
    if (f.empty) return 'E';
    if (f.loading) return 'L';
    return f.rows > 0 ? 'R' : '_';
  };
  const show = (seen) => seen.map(letter).join('');

  // Both answers held: the homeserver's page alone is no answer.
  await page.evaluate(() => {
    Reflect.get(window, 'switchHold')('notifications.local');
    Reflect.get(window, 'switchHold')('notifications.stillUnread');
  });
  await watch();
  pageRequests.length = 0;
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  await eventually(() => pageRequests.includes(''), PATIENCE);
  await page.waitForFunction(
    () =>
      Reflect.get(window, 'switchPending')('notifications.local') &&
      Reflect.get(window, 'switchPending')('notifications.stillUnread'),
    undefined,
    PATIENCE
  );
  // Long enough for the page list to have been taken in.
  await delay(1500);
  await page.getByTestId('notifications-loading').waitFor(PATIENCE);
  await page.evaluate(() => {
    Reflect.get(window, 'switchRelease')('notifications.local');
    Reflect.get(window, 'switchRelease')('notifications.stillUnread');
  });
  const group = roomGroup(list, room);
  const row = (id) => group.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  await row(first).waitFor(PATIENCE);
  await delay(500);
  let seen = await frames();
  assert.ok(!seen.some((f) => f.empty), `"No new notifications" before the answer: ${show(seen)}`);

  read.add(first);
  await group.getByRole('button', { name: /^Mark as read/ }).click();
  await row(first).waitFor({ state: 'detached', ...PATIENCE });
  await delay(1000);

  // A new mention while this device's rows are held: the page keeps what it
  // showed (other rooms' rows, or "No new notifications" when there are none)
  // until the new row is there, without loading cards in between.
  await watch();
  await page.evaluate(() => Reflect.get(window, 'switchHold')('notifications.local'));
  const second = await notify('The fog horn is back');
  await page.evaluate((id) => Reflect.set(window, 'emptyFlashTarget', id), second);
  await page.waitForFunction(
    () => Reflect.get(window, 'switchPending')('notifications.local'),
    undefined,
    PATIENCE
  );
  await delay(1000);
  await page.evaluate(() => Reflect.get(window, 'switchRelease')('notifications.local'));
  await eventually(
    async () => {
      if ((await row(second).count()) > 0) return true;
      await page.getByRole('button', { name: 'Refresh' }).click();
      return false;
    },
    { ...PATIENCE, every: 3000 }
  );
  seen = await frames();
  const before = seen.slice(
    0,
    seen.findIndex((f) => f.target)
  );
  const held = before.length > 0 ? letter(before[0]) : '?';
  assert.ok(
    (held === 'E' || held === 'R') && before.every((f) => letter(f) === held),
    `the page did not keep what it showed until the new row: ${show(before)}`
  );
  await page.evaluate(() => Reflect.set(window, 'emptyFlashFrames', undefined));
};

// On a phone-sized window, the rows a room lists stay on screen, in the
// same elements, with their quotes, while a new message and a new mention
// in the rooms are checked: in no frame does a row that was shown go
// missing, its group or row get replaced, or its quote turn to loading,
// and the row first in sight stays where it is while a newer row comes
// above it.
const checkRowsKept = async (me, friend) => {
  const tower = await friend.createRoom({ name: 'Signal tower', preset: 'public_chat' });
  const shed = await friend.createRoom({ name: 'Boat shed', preset: 'public_chat' });
  await me.join(tower);
  await me.join(shed);
  const mention = (room, body, relation = undefined) =>
    friend.sendEvent(room, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [me.userId] },
      ...(relation && { 'm.relates_to': relation }),
    });
  const quoted = await friend.send(tower, 'The tide table is posted');
  const reply = await mention(tower, 'Is that the new one?', {
    'm.in_reply_to': { event_id: quoted },
  });
  const above = [];
  for (let i = 1; i <= 4; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    above.push(await mention(shed, `Oars number ${i} are drying`));
  }
  listNotifications = async (from) => {
    if (from) return { body: { notifications: [] } };
    const latest = await Promise.all([friend.latest(shed, 20), friend.latest(tower, 20)]);
    const events = latest.flatMap((roomEvents, index) =>
      roomEvents
        .filter((event) => event.content?.['m.mentions']?.user_ids?.includes(me.userId))
        .map((event) => ({ roomId: index === 0 ? shed : tower, event }))
    );
    return {
      body: {
        notifications: events
          .sort((a, b) => b.event.origin_server_ts - a.event.origin_server_ts)
          .map(({ roomId, event }) => ({
            room_id: roomId,
            ts: event.origin_server_ts,
            event,
            read: false,
          })),
      },
    };
  };

  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const shown = [...above, reply];
  const row = (id) => list.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  await eventually(
    async () => {
      const counts = await Promise.all(shown.map((id) => row(id).count()));
      if (counts.every((count) => count === 1)) return true;
      await page.getByRole('button', { name: 'Refresh' }).click();
      return false;
    },
    { ...PATIENCE, every: 3000 }
  );
  await row(reply).getByText('The tide table is posted').waitFor(PATIENCE);

  const wide = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 640 });
  try {
    await row(reply).waitFor(PATIENCE);
    await row(reply).getByText('The tide table is posted').waitFor(PATIENCE);
    // The quoted row first in sight, under the shed's rows.
    await row(reply).evaluate((node) => node.scrollIntoView({ block: 'start' }));
    await delay(1000);
    await page.evaluate(
      ({ ids, quoting }) => {
        const inbox = document.querySelector('[data-testid="inbox-notifications"]');
        const groups = [...inbox.querySelectorAll('[data-testid="search-result-group"]')];
        const rows = ids.map((id) => inbox.querySelector(`[data-event-id="${id}"]`));
        const where = (node) => node.getBoundingClientRect().top;
        const start = where(rows[ids.indexOf(quoting)]);
        const frames = [];
        Reflect.set(window, 'keptFrames', frames);
        const tick = () => {
          if (Reflect.get(window, 'keptFrames') !== frames) return;
          const replyRow = inbox.querySelector(`[data-event-id="${quoting}"]`);
          frames.push({
            missing: ids.filter((id) => !inbox.querySelector(`[data-event-id="${id}"]`)),
            replaced:
              groups.filter((node) => !node.isConnected).length +
              rows.filter((node) => !node.isConnected).length,
            quote: !!replyRow?.textContent.includes('The tide table is posted'),
            moved: replyRow ? Math.round(where(replyRow) - start) : null,
            rows: inbox.querySelectorAll('[data-testid="search-result"]').length,
          });
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      },
      { ids: shown, quoting: reply }
    );

    // Both checks held while the rooms change: a new message in the tower
    // (its count moves) and a new mention in the shed (a row above).
    await page.evaluate(() => {
      Reflect.get(window, 'switchHold')('notifications.local');
      Reflect.get(window, 'switchHold')('notifications.stillUnread');
    });
    await friend.send(tower, 'Fog is rolling in');
    const newest = await mention(shed, 'Oars number 5 are drying');
    await delay(2500);
    await page.evaluate(() => {
      Reflect.get(window, 'switchRelease')('notifications.local');
      Reflect.get(window, 'switchRelease')('notifications.stillUnread');
    });
    await row(newest).waitFor({ state: 'attached', ...PATIENCE });
    await delay(1500);
    const frames = await page.evaluate(() => {
      const seen = Reflect.get(window, 'keptFrames');
      Reflect.set(window, 'keptFrames', undefined);
      return seen;
    });
    assert.ok(frames.length > 10, `too few frames: ${frames.length}`);
    const bad = frames.filter(
      (f) => f.missing.length > 0 || f.replaced > 0 || !f.quote || Math.abs(f.moved ?? 99) > 1
    );
    assert.deepEqual(
      bad.slice(0, 5),
      [],
      `${bad.length} of ${frames.length} frames lost, replaced or moved a shown row`
    );
    assert.ok(frames.at(-1).rows > shown.length, 'the newer mention never came');

    // At the very top of the list a newer row simply shows at the top while
    // nobody is at the list; with the pointer over it, or a finger on it,
    // the rows under it hold and the newer row shows once it is gone.
    const scroller = await list.evaluateHandle((node) => {
      let box = node;
      while (box && !['auto', 'scroll'].includes(getComputedStyle(box).overflowY)) {
        box = box.parentElement;
      }
      return box;
    });
    const header = page.getByRole('heading', { name: 'Notifications', exact: true });
    const away = async () => {
      const box = await header.boundingBox();
      await page.mouse.move(box.x + 2, box.y + 2);
    };
    const toTop = async () => {
      await scroller.evaluate((box) => {
        box.scrollTop = 0; // eslint-disable-line no-param-reassign
      });
      await delay(500);
    };
    const firstInSight = () =>
      scroller.evaluate((box) => {
        const { top } = box.getBoundingClientRect();
        const rows = [...box.querySelectorAll('[data-testid="search-result"][data-event-id]')];
        const first = rows.find((node) => node.getBoundingClientRect().bottom > top);
        return {
          id: first?.getAttribute('data-event-id'),
          top: first ? Math.round(first.getBoundingClientRect().top - top) : null,
          scrollTop: box.scrollTop,
        };
      });
    const showsAtTop = async (id) =>
      eventually(async () => {
        const seen = await firstInSight();
        return seen.id === id && seen.scrollTop < 1;
      }, PATIENCE);
    const topOf = (id) =>
      scroller.evaluate((box, eventId) => {
        const node = box.querySelector(`[data-testid="search-result"][data-event-id="${eventId}"]`);
        return node
          ? Math.round(node.getBoundingClientRect().top - box.getBoundingClientRect().top)
          : null;
      }, id);
    // The row under the reader stays where it was, and the newer row is
    // held above it.
    const heldFor = async (before, id, what) => {
      await row(id).waitFor({ state: 'attached', ...PATIENCE });
      await delay(1000);
      const top = await topOf(before.id);
      const scrollTop = await scroller.evaluate((box) => box.scrollTop);
      assert.ok(
        top !== null && Math.abs(top - before.top) <= 1,
        `${what}: the row under the reader moved (${JSON.stringify({ before, top, scrollTop })})`
      );
      assert.ok(scrollTop > 0, `${what}: the newer row was not held above`);
    };

    await away();
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await toTop();
    const atTop = await mention(shed, 'Oars number 6 are drying');
    await row(atTop).waitFor({ state: 'attached', ...PATIENCE });
    await showsAtTop(atTop);

    const hovered = await firstInSight();
    const rowBox = await row(hovered.id).boundingBox();
    await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
    const underPointer = await mention(shed, 'Oars number 7 are drying');
    await heldFor(hovered, underPointer, 'pointer');
    await away();
    await showsAtTop(underPointer);

    const touchable = await page.evaluate(() => typeof TouchEvent === 'function');
    if (touchable) {
      const touched = await firstInSight();
      await touchesIn(page);
      const touches = (type) =>
        scroller.evaluate(
          (box, name) =>
            box.dispatchEvent(
              new TouchEvent(name, { bubbles: true, touches: window.touchList([]) })
            ),
          type
        );
      await touches('touchstart');
      const underFinger = await mention(shed, 'Oars number 8 are drying');
      await heldFor(touched, underFinger, 'touch');
      await touches('touchend');
      await showsAtTop(underFinger);
    }
    await scroller.dispose();
  } finally {
    await page.setViewportSize(wide ?? { width: 1280, height: 720 });
  }
};

// Two accounts signed in at once: each account's inbox lists only its own
// rows, and keeps them on screen, in the same elements, while a new message
// and a new mention in its room are checked; switching to the other account
// and back shows each its own list again.
const checkTwoAccounts = async (me, friend, second, secondAccount) => {
  listNotifications = undefined;
  const lock = await friend.createRoom({ name: 'Lock keeper', preset: 'public_chat' });
  await second.join(lock);
  const mentionSecond = (body) =>
    friend.sendEvent(lock, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'm.mentions': { user_ids: [second.userId] },
    });
  const first = await mentionSecond('The gates open at noon');
  // The first account's own row, in a room it never opened.
  const weir = await friend.createRoom({ name: 'Weir', preset: 'public_chat' });
  await me.join(weir);
  const own = await friend.sendEvent(weir, 'm.room.message', {
    msgtype: 'm.text',
    body: 'The weir needs clearing',
    'm.mentions': { user_ids: [me.userId] },
  });

  const list = page.getByTestId('inbox-notifications');
  const row = (id) => list.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
  const listed = (id) =>
    eventually(
      async () => {
        if ((await row(id).count()) > 0) return true;
        await page.getByRole('button', { name: 'Refresh' }).click();
        return false;
      },
      { ...PATIENCE, every: 3000 }
    );
  await openHomeNotifications(page);
  await listed(own);
  await delay(1500);
  const shownIds = () =>
    list
      .locator('[data-testid="search-result"]')
      .evaluateAll((rows) => rows.map((node) => node.getAttribute('data-event-id')));
  const ownRows = await shownIds();

  await addAccount(page, secondAccount, PATIENCE);
  await openHomeNotifications(page);
  await listed(first);
  const onlyRoom = async (roomId) => {
    const rooms = await list
      .locator('[data-testid="search-result-group"]')
      .evaluateAll((groups) => groups.map((group) => group.getAttribute('data-room-id')));
    assert.ok(rooms.length > 0, 'no rows listed');
    assert.deepEqual([...new Set(rooms)], [roomId], 'rows of another account are listed');
  };
  await onlyRoom(lock);

  // Every frame keeps the row shown, in the same element.
  await page.evaluate((id) => {
    const node = document.querySelector(`[data-testid="search-result"][data-event-id="${id}"]`);
    const frames = [];
    Reflect.set(window, 'accountFrames', frames);
    const tick = () => {
      if (Reflect.get(window, 'accountFrames') !== frames) return;
      frames.push(node.isConnected);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, first);
  await friend.send(lock, 'The water is rising');
  const next = await mentionSecond('The gates are open');
  await row(next).waitFor({ state: 'attached', ...PATIENCE });
  await delay(1500);
  const frames = await page.evaluate(() => {
    const seen = Reflect.get(window, 'accountFrames');
    Reflect.set(window, 'accountFrames', undefined);
    return seen;
  });
  assert.ok(frames.length > 10, `too few frames: ${frames.length}`);
  assert.equal(
    frames.filter((shown) => !shown).length,
    0,
    `the second account's row left the screen in ${frames.length} frames`
  );

  // The first account's inbox has its own rows, none of the second's.
  await openAccount(page, me.userId, PATIENCE);
  await openHomeNotifications(page);
  await listed(own);
  await eventually(async () => {
    const shown = await shownIds();
    return ownRows.every((id) => shown.includes(id));
  }, PATIENCE).catch(async (error) => {
    console.error(`before ${JSON.stringify(ownRows)} after ${JSON.stringify(await shownIds())}`);
    throw error;
  });
  assert.equal(await list.locator(`[data-room-id="${lock}"]`).count(), 0);

  // And back: the second account's rows again, only its own.
  await openAccount(page, second.userId, PATIENCE);
  await openHomeNotifications(page);
  await row(first).waitFor(PATIENCE);
  await row(next).waitFor(PATIENCE);
  await onlyRoom(lock);
};

// A mention from someone the account then ignores, on another device,
// leaves the list as the ignore list arrives, and stays gone.
const checkIgnoredSender = async (me, other) => {
  const room = await other.createRoom({ name: 'Boathouse', preset: 'public_chat' });
  await me.join(room);
  const said = await other.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Come and see the new boat',
    'm.mentions': { user_ids: [me.userId] },
  });
  listNotifications = async (from) => {
    if (from) return { body: { notifications: [] } };
    const events = (await other.latest(room, 10)).filter((event) => event.event_id === said);
    return {
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: false,
        })),
      },
    };
  };
  await page.getByTestId('home-tab').click();
  await navRow(page, room).waitFor(PATIENCE);
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const row = roomGroup(list, room).locator(
    `[data-testid="search-result"][data-event-id="${said}"]`
  );
  await eventually(
    async () => {
      if ((await row.count()) > 0) return true;
      await page.getByRole('button', { name: 'Refresh' }).click();
      return false;
    },
    { ...PATIENCE, every: 3000 }
  );
  const before = (await me.getAccountData('m.ignored_user_list').catch(() => null)) ?? {};
  await me.setAccountData('m.ignored_user_list', {
    ignored_users: { ...(before.ignored_users ?? {}), [other.userId]: {} },
  });
  await row.waitFor({ state: 'detached', ...PATIENCE });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await delay(3000);
  assert.equal(await row.count(), 0, 'the ignored sender came back');
};

// A message already read that its author edits to mention the account is
// listed: the edit is unread although the message it changed was read.
const checkEditedMention = async (me, friend) => {
  const room = await friend.createRoom({ name: 'Signal Tower', preset: 'public_chat' });
  await me.join(room);
  const message = await friend.send(room, 'The tower light is out');
  await me.readUpTo(room, message);
  const localpart = me.userId.slice(1).split(':')[0];
  const edit = await friend.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `* ${localpart}: the tower light is out`,
    'm.new_content': {
      msgtype: 'm.text',
      body: `${localpart}: the tower light is out`,
      'm.mentions': { user_ids: [me.userId] },
    },
    'm.mentions': { user_ids: [me.userId] },
    'm.relates_to': { rel_type: 'm.replace', event_id: message },
  });
  listNotifications = async (from) => {
    if (from) return { body: { notifications: [] } };
    const events = (await friend.latest(room, 10)).filter((event) => event.event_id === edit);
    return {
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: false,
        })),
      },
    };
  };
  await page.getByTestId('home-tab').click();
  await navRow(page, room).waitFor(PATIENCE);
  await openHomeNotifications(page);
  const list = page.getByTestId('inbox-notifications');
  await list.waitFor(PATIENCE);
  const shown = roomGroup(list, room).getByText(`${localpart}: the tower light is out`);
  await eventually(
    async () => {
      if ((await shown.count()) > 0) return true;
      await page.getByRole('button', { name: 'Refresh' }).click();
      return false;
    },
    { ...PATIENCE, every: 3000 }
  ).catch(() => {
    throw new Error('the edit that mentions the account is not listed');
  });
  // It stays once the homeserver's row is checked, and after a refresh.
  await delay(3000);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await delay(3000);
  assert.ok((await shown.count()) > 0, 'the edit that mentions the account left the list');
};

// Runs in the page: answers chosen commands of the backend with a given
// answer instead of the backend's own (`answerCommand(method, answer)`).
function installCommandAnswers() {
  const answers = new Map();
  const asked = new Map();
  Reflect.set(window, 'answerCommand', (method, answer) => answers.set(method, answer));
  [Worker, MessagePort].forEach((transport) => {
    const handler = Object.getOwnPropertyDescriptor(transport.prototype, 'onmessage');
    Object.defineProperty(transport.prototype, 'onmessage', {
      ...handler,
      set(listener) {
        handler.set.call(
          this,
          listener &&
            ((event) => {
              const down = event.data;
              const answer = down?.t === 'res' ? asked.get(down.id) : undefined;
              if (!answer) {
                listener.call(this, event);
                return;
              }
              asked.delete(down.id);
              const data = { t: 'res', id: down.id, ...answer };
              listener.call(this, new MessageEvent('message', { data }));
            })
        );
      },
    });
    const { prototype } = transport;
    const send = prototype.postMessage;
    prototype.postMessage = function postMessage(message, ...rest) {
      if (message?.t === 'req' && answers.has(message.method)) {
        asked.set(message.id, answers.get(message.method));
      }
      return send.call(this, message, ...rest);
    };
  });
}

// A check that fails is not an answer: with the homeserver's unread row
// unchecked and nothing of this device's own, the page says the check
// failed, never that everything was read.
const checkFailedCheck = async (me, other) => {
  const room = await other.createRoom({ name: 'Ferry Dock', preset: 'public_chat' });
  await me.join(room);
  const localpart = other.userId.slice(1).split(':')[0];
  const said = await me.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text',
    body: `${localpart}: the dock opens at six`,
    'm.mentions': { user_ids: [other.userId] },
  });
  listNotifications = async (from) => {
    if (from) return { body: { notifications: [] } };
    const events = (await me.latest(room, 10)).filter((event) => event.event_id === said);
    return {
      body: {
        notifications: events.map((event) => ({
          room_id: room,
          ts: event.origin_server_ts,
          event,
          read: false,
        })),
      },
    };
  };
  const context = await browser.newContext();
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
  await context.addInitScript(installCommandAnswers);
  const tab = await context.newPage();
  tab.on('pageerror', (error) => errors.push(error.message));
  await goOnUnverified(tab);
  await tab.goto(`${base}/#/login/${encodeURIComponent(proxy.url)}/`);
  await tab.locator('input[name="usernameInput"]').fill(accounts[3].user);
  await tab.locator('input[name="passwordInput"]').fill(accounts[3].password);
  await tab.getByRole('button', { name: 'Sign In', exact: true }).click();
  await navRow(tab, room).waitFor(PATIENCE);
  await tab.evaluate(() => {
    const answer = Reflect.get(window, 'answerCommand');
    answer('notifications.local', { ok: true, result: [] });
    answer('notifications.stillUnread', {
      ok: false,
      error: { code: 'internal', message: 'The unread check failed' },
    });
    const frames = [];
    Reflect.set(window, 'failedCheckFrames', frames);
    const tick = () => {
      const list = document.querySelector('[data-testid="inbox-notifications"]');
      if (list) frames.push(list.textContent.includes('No new notifications'));
      if (frames.length < 2000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await openHomeNotifications(tab);
  const list = tab.getByTestId('inbox-notifications');
  await list.getByText('The unread check failed').waitFor(PATIENCE);
  await delay(1000);
  const frames = await tab.evaluate(() => Reflect.get(window, 'failedCheckFrames'));
  assert.ok(frames.length > 0 && !frames.includes(true), 'the page said everything was read');
  await context.close();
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
  // A neighbor shares a quiet room with the account, so long ago that the
  // device will not hold the neighbor's membership: only the account
  // writes there since.
  const neighbor = accounts.length > 2 ? await device(homeserver, accounts[2]) : undefined;
  if (neighbor) {
    const pier = await neighbor.createRoom({ name: 'Pier', preset: 'public_chat' });
    await me.join(pier);
    for (let i = 0; i < 25; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await me.send(pier, `Note to self ${i + 1}`);
    }
  }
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
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await navRow(page, harbor).waitFor(PATIENCE);

  // Home's Notifications row opens the notifications.
  await openHomeNotifications(page);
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
    // mention), so "Mentions" keeps both.
    await list.getByRole('button', { name: 'Mentions', exact: true }).click();
    await eventually(
      async () => (await results.count()) === 1 && (await directResults.count()) === 1,
      PATIENCE
    );
    await results.first().getByText('can you take the next one?', { exact: false }).waitFor();

    // A notification opens its room at the message.
    await results.first().getByText('can you take the next one?', { exact: false }).click();
    await page.getByTestId('room-title').getByText('Harbor', { exact: true }).waitFor(PATIENCE);
    await eventually(
      () => page.url().includes(encodeURIComponent(mention)) || page.url().includes(mention)
    );
  }

  await checkGroupActions(me, friend);
  await checkColdQuote(me, friend);
  await checkReadScope(me, friend, false);
  await checkReadScope(me, friend, true);
  await checkFreshQuote(me, friend);
  await checkLocalReceipts(me, friend);
  if (neighbor) await checkSharedInviter(me, neighbor, friend);
  await checkNoEmptyFlash(me, friend);
  await checkRowsKept(me, friend);
  await checkEditedMention(me, friend);
  if (accounts.length > 3) await checkIgnoredSender(me, await device(homeserver, accounts[3]));
  if (accounts.length > 3) await checkFailedCheck(me, await device(homeserver, accounts[3]));
  if (neighbor) await checkTwoAccounts(me, friend, neighbor, accounts[2]);
  assert.deepEqual(errors, []);
};

try {
  try {
    await run();
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = page ? await page.evaluate(() => document.body.innerText).catch(() => '') : '';
    if (page) console.error(['URL', page.url()].join(': '));
    if (page && process.env.ROOM_TEST_SCREENSHOT) {
      await page
        .screenshot({ path: `${process.env.ROOM_TEST_SCREENSHOT}-inbox-failure.png` })
        .catch(() => {});
    }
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
      readScope: true,
      freshQuote: true,
      pagination: true,
      scrollToTop: true,
      sharedInviter: accounts.length > 2,
      noEmptyFlash: true,
      rowsKept: true,
      editedMention: true,
      ignoredSender: accounts.length > 3,
      failedCheck: accounts.length > 3,
      twoAccounts: accounts.length > 2,
    })
  );
} finally {
  await browser.close();
  proxy.close();
}
