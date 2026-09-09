/* eslint-disable no-await-in-loop, no-restricted-syntax, no-console */
import { performance } from 'node:perf_hooks';
import {
  createClient,
  MatrixClient,
  MatrixEvent,
  Room,
  EventType,
  NotificationCountType,
} from 'matrix-js-sdk';
import { refreshLocalNotifications } from '../src/app/notifications/local';
import { getDefaultNotificationSettings } from '../src/app/notifications/policy';

// Same simple-room workload used in the review, plus the real SDK timeline.
// No network requests; run with: node node_modules/tsx/dist/cli.mjs tests/notification-badges.bench.ts
const userId = '@test:example.org';
for (const realSdk of [false, true]) {
  for (const count of [1000, 5000]) {
    const events = Array.from(
      { length: count },
      (_, i) =>
        new MatrixEvent({
          event_id: `$${i}`,
          room_id: '!room:example.org',
          sender: '@other:example.org',
          origin_server_ts: i,
          type: EventType.RoomMessage,
          content: {
            msgtype: 'm.text',
            format: 'org.matrix.custom.html',
            body: 'A routine message about the project with some useful details and a link https://example.org.',
            formatted_body:
              'A routine <b>message</b> about the project with some useful details and a <a href="https://example.org">link</a>.',
          },
        })
    );
    const mx = createClient({ baseUrl: 'https://example.invalid', userId });
    let room: Room;
    if (realSdk) {
      room = new Room('!room:example.org', mx, userId);
      mx.store.storeRoom(room);
      room.updateMyMembership('join' as Parameters<Room['updateMyMembership']>[0]);
      await room.addLiveEvents(events, { addToState: false });
      room.setUnreadNotificationCount(NotificationCountType.Total, count);
    } else {
      room = {
        roomId: '!room:example.org',
        accountData: new Map(),
        getMyMembership: () => 'join',
        hasEncryptionStateEvent: () => false,
        getThreads: () => [],
        getUnfilteredTimelineSet: () => ({}),
        getLiveTimeline: () => ({ getEvents: () => events, getPaginationToken: () => null }),
        getEventReadUpTo: () => undefined,
        hasUserReadEvent: () => false,
        compareEventOrdering: () => null,
        getUnreadNotificationCount: () => count,
        getRoomUnreadNotificationCount: () => count,
        findEventById: () => undefined,
      } as unknown as Room;
    }
    mx.getUser = (() => ({ displayName: 'Test' })) as unknown as MatrixClient['getUser'];
    mx.getPushActionsForEvent = () => ({ notify: true, tweaks: { highlight: false } });
    const settings = getDefaultNotificationSettings();
    settings.keywords = ['release'];
    settings.roomOverrides[room.roomId] = { regularMessages: 'notify_loud' };
    const run = () => refreshLocalNotifications(mx, room, settings, new Set());
    const coldStart = performance.now();
    run();
    const coldMs = performance.now() - coldStart;
    for (let i = 0; i < 3; i += 1) run();
    const start = performance.now();
    for (let i = 0; i < 10; i += 1) run();
    console.log(
      JSON.stringify({
        realSdk,
        unread: count,
        initialMs: Math.round(coldMs),
        cachedRefreshMs: (performance.now() - start) / 10,
      })
    );
  }
}

// Real receipt positions from the second review: large timelines with almost
// nothing left unread. Construction is outside the timed section.
for (const count of [6000, 10000]) {
  const mx = createClient({ baseUrl: 'https://example.invalid', userId });
  const room = new Room('!room:example.org', mx, userId);
  mx.store.storeRoom(room);
  room.updateMyMembership('join' as Parameters<Room['updateMyMembership']>[0]);
  const events = Array.from({ length: count }, (_, i) => new MatrixEvent({
    event_id: `$${i}`, room_id: room.roomId, sender: '@other:example.org',
    origin_server_ts: i, type: EventType.RoomMessage, content: { msgtype: 'm.text', body: 'hello' },
  }));
  await room.addLiveEvents(events, { addToState: false });
  mx.getPushActionsForEvent = () => ({ notify: true, tweaks: { highlight: false } });
  const settings = getDefaultNotificationSettings();
  settings.defaults.room = 'notify_loud';
  for (const unread of [1, 0]) {
    room.addReceipt(new MatrixEvent({ type: EventType.Receipt, content: {
      [`$${count - unread - 1}`]: { 'm.read': { [userId]: { ts: count, thread_id: 'main' } } },
    } }));
    const run = () => refreshLocalNotifications(mx, room, settings, new Set());
    run();
    const start = performance.now();
    for (let i = 0; i < 10; i += 1) run();
    console.log(JSON.stringify({ loaded: count, unread, cachedRefreshMs: (performance.now() - start) / 10 }));
  }
}
