/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, MatrixEvent, Room, EventType } from 'matrix-js-sdk';
import { createTimelineUnreadLookup } from './readLookup';
import { isLocallyUnread, refreshLocalNotifications } from './local';
import { shouldTrackNotificationEvent } from './matrix';
import { getDefaultNotificationSettings } from './policy';

const me = '@me:local';
const makeEvent = (i: number, content = {}, ts = i) =>
  new MatrixEvent({
    event_id: `$${i}`,
    room_id: '!r:local',
    sender: '@other:local',
    type: EventType.RoomMessage,
    origin_server_ts: ts,
    content: { msgtype: 'm.text', body: 'hello', ...content },
  });
const fixture = async (count: number, disorder = false) => {
  const mx = createClient({ baseUrl: 'https://example.invalid', userId: me });
  mx.supportsThreads = () => true;
  const room = new Room('!r:local', mx, me);
  mx.store.storeRoom(room);
  room.updateMyMembership('join' as Parameters<Room['updateMyMembership']>[0]);
  const events = Array.from({ length: count }, (_, i) =>
    makeEvent(i, {}, disorder ? (i * 43) % count : i)
  );
  await room.addLiveEvents(events, { addToState: false });
  mx.getPushActionsForEvent = () => ({ notify: true, tweaks: { highlight: false } });
  return { room, mx, events };
};
const receipt = (room: Room, id: string, type = 'm.read', scope: string | null = 'main') => {
  room.addReceipt(
    new MatrixEvent({
      type: EventType.Receipt,
      content: {
        [id]: { [type]: { [me]: { ts: 10000, ...(scope ? { thread_id: scope } : {}) } } },
      },
    })
  );
};
const compare = (room: Room, events: MatrixEvent[]) => {
  const eligible = (event: MatrixEvent) => shouldTrackNotificationEvent(event, me, true);
  const fast = createTimelineUnreadLookup(room, me, eligible, (event) =>
    isLocallyUnread(room, event, me)
  );
  events
    .filter(eligible)
    .forEach((event) => assert.equal(fast(event), isLocallyUnread(room, event, me), event.getId()));
};

test('batched read decisions agree with SDK for unordered timestamps, private receipts and fully-read moves', async () => {
  for (const disorder of [false, true]) {
    const { room, events } = await fixture(90, disorder);
    compare(room, events);
    receipt(room, '$25');
    compare(room, events);
    receipt(room, '$60', 'm.read.private');
    compare(room, events);
    for (const id of ['$80', '$10']) {
      room.accountData.set(EventType.FullyRead, new MatrixEvent({ content: { event_id: id } }));
      compare(room, events);
    }
  }
});

test('threaded and unthreaded receipts retain SDK semantics with interleaved timestamps', async () => {
  const { room, events } = await fixture(50, true);
  const replies = Array.from({ length: 30 }, (_, i) =>
    makeEvent(
      100 + i,
      { 'm.relates_to': { rel_type: 'm.thread', event_id: '$0', is_falling_back: true } },
      (i * 7) % 45
    )
  );
  const thread = room.createThread('$0', events[0], [], false);
  await thread.addEvents(replies, false);
  assert.equal(
    thread.liveTimeline.getEvents().filter((event) => event.getId() !== '$0').length,
    30
  );
  assert.equal(room.findEventById('$115'), replies[15]);
  const all = [...events, ...replies];
  compare(room, all);
  receipt(room, '$115', 'm.read', '$0');
  compare(room, all);
  receipt(room, '$120', 'm.read.private', null);
  compare(room, all);
  receipt(room, '$30');
  compare(room, all);
});

test('a superseded legacy receipt cannot establish a main timeline read prefix', async () => {
  const { room, events } = await fixture(3);
  events[1].event.origin_server_ts = 10;
  events[2].event.origin_server_ts = 4;
  const reply = makeEvent(100, { 'm.relates_to': { rel_type: 'm.thread', event_id: '$0' } }, 9);
  const thread = room.createThread('$0', events[0], [], false);
  await thread.addEvents([reply], false);
  receipt(room, '$2', 'm.read.private', null);
  receipt(room, '$100', 'm.read', null);
  assert.equal(isLocallyUnread(room, events[1], me), true);
  compare(room, [...events, reply]);
});

const own = (i: number, content = {}, ts = i) => {
  const event = makeEvent(i, content, ts);
  event.event.sender = me;
  event.sender = null;
  return event;
};

test('without receipts, only events after the user’s own latest event stay unread', async () => {
  for (const disorder of [false, true]) {
    const { room, events } = await fixture(40, disorder);
    // Paginated-in history gets no synthetic receipt, so no receipt covers anything.
    const older = [own(-1, {}, -1), ...Array.from({ length: 20 }, (_, i) => makeEvent(-2 - i))];
    room.addEventsToTimeline(older, true, false, room.getLiveTimeline());
    assert.equal(room.getReadReceiptForUserId(me), null);
    const all = [...older, ...events];
    assert.equal(isLocallyUnread(room, older[5], me), false);
    assert.equal(isLocallyUnread(room, events[5], me), true);
    compare(room, all);
  }
});

test('a thread root the user replied in is read even behind an older main receipt', async () => {
  const { room, events } = await fixture(20);
  const thread = room.createThread('$8', events[8], [], false);
  await thread.addEvents(
    [own(100, { 'm.relates_to': { rel_type: 'm.thread', event_id: '$8' } }, 21)],
    false
  );
  receipt(room, '$3');
  assert.equal(isLocallyUnread(room, events[8], me), false);
  assert.equal(isLocallyUnread(room, events[7], me), true);
  compare(room, events);
});

test('large read timelines need bounded SDK checks and can become unread after a fully-read move', async () => {
  const { room, mx, events } = await fixture(10000);
  const original = room.hasUserReadEvent.bind(room);
  let calls = 0;
  room.hasUserReadEvent = (user, id) => {
    calls += 1;
    return original(user, id);
  };
  const settings = getDefaultNotificationSettings();
  settings.defaults.room = 'notify_loud';
  receipt(room, '$9998');
  calls = 0;
  assert.equal(refreshLocalNotifications(mx, room, settings, new Set())?.total, 1);
  assert.ok(calls < 25, `SDK checks: ${calls}`);
  receipt(room, '$9999');
  calls = 0;
  assert.equal(refreshLocalNotifications(mx, room, settings, new Set()), undefined);
  assert.ok(calls < 25, `SDK checks: ${calls}`);
  // Exercise the independent m.fully_read marker without a monotonic SDK receipt.
  const other = await fixture(3);
  other.room.accountData.set(EventType.FullyRead, new MatrixEvent({ content: { event_id: '$2' } }));
  assert.equal(refreshLocalNotifications(other.mx, other.room, settings, new Set()), undefined);
  other.room.accountData.set(EventType.FullyRead, new MatrixEvent({ content: { event_id: '$0' } }));
  assert.equal(refreshLocalNotifications(other.mx, other.room, settings, new Set())?.total, 2);
  assert.equal(events.length, 10000);
});

test('canceling a local redaction restores unread notification on the same event object', async () => {
  const { room, mx, events } = await fixture(1);
  const settings = getDefaultNotificationSettings();
  settings.defaults.room = 'notify_loud';
  const run = () => refreshLocalNotifications(mx, room, settings, new Set());
  assert.equal(run()?.highlight, 1);
  events[0].markLocallyRedacted(
    new MatrixEvent({
      type: EventType.RoomRedaction,
      event_id: '$redaction',
      room_id: room.roomId,
      sender: me,
      redacts: events[0].getId(),
      content: {},
    })
  );
  assert.equal(run()?.highlight ?? 0, 0);
  events[0].unmarkLocallyRedacted();
  assert.equal(run()?.highlight, 1);
});
