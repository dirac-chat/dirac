import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EventType,
  MatrixClient,
  MatrixEvent,
  NotificationCountType,
  Room,
  Thread,
} from 'matrix-js-sdk';
import {
  classifyMatrixNotification,
  getLocalNotifications,
  refreshLocalNotifications,
} from './local';
import { getDefaultNotificationSettings } from './policy';

const userId = '@test:example.org';
const message = (body: string, id = '$event') =>
  new MatrixEvent({
    event_id: id,
    room_id: '!room:example.org',
    sender: '@bob:example.org',
    origin_server_ts: 10,
    type: EventType.RoomMessage,
    content: { msgtype: 'm.text', body },
  });
const fixture = (events: MatrixEvent[], encrypted = false) => {
  const read = new Set<string>();
  const state = {
    total: 0,
    highlight: 0,
    threadTotal: 0,
    threadHighlight: 0,
    backToken: null as string | null,
  };
  const threads: Thread[] = [];
  const accountData = new Map<string, MatrixEvent>();
  const room = {
    getMember: () => null,
    roomId: '!room:example.org',
    accountData,
    getMyMembership: () => 'join',
    getThreads: () => threads,
    hasEncryptionStateEvent: () => encrypted,
    getLiveTimeline: () => ({ getEvents: () => events, getPaginationToken: () => state.backToken }),
    getUnfilteredTimelineSet: () => ({
      relations: { getAllChildEventsForEvent: () => events.filter((e) => e.isRelation()) },
    }),
    findEventById: (id: string) => events.find((event) => event.getId() === id),
    getEventReadUpTo: () => undefined,
    hasUserReadEvent: (_user: string, id: string) => read.has(id),
    compareEventOrdering: (a: string, b: string) => {
      const left = events.findIndex((event) => event.getId() === a);
      const right = events.findIndex((event) => event.getId() === b);
      return left < 0 || right < 0 ? null : left - right;
    },
    getUnreadNotificationCount: (kind: NotificationCountType) =>
      kind === NotificationCountType.Highlight
        ? state.highlight + state.threadHighlight
        : state.total + state.threadTotal,
    getThreadUnreadNotificationCount: (_id: string, kind: NotificationCountType) =>
      kind === NotificationCountType.Highlight ? state.threadHighlight : state.threadTotal,
    getRoomUnreadNotificationCount: (kind: NotificationCountType) =>
      kind === NotificationCountType.Highlight ? state.highlight : state.total,
  } as unknown as Room;
  const mx = {
    getUserId: () => userId,
    getUser: () => ({ displayName: 'Test' }),
    getRoom: () => room,
    getPushActionsForEvent: () => ({ notify: true, tweaks: { highlight: false } }),
  } as unknown as MatrixClient;
  const settings = getDefaultNotificationSettings();
  settings.keywords = ['release'];
  const directs = new Set<string>();
  const refresh = () => refreshLocalNotifications(mx, room, settings, directs);
  return { mx, room, state, accountData, settings, directs, refresh, read, threads };
};

test('loud DMs and channels get red badges; DM silence and channel silence stay distinct', () => {
  [false, true].forEach((encrypted) => {
    const event = message('Hello');
    const f = fixture([event], encrypted);
    f.directs.add(f.room.roomId);
    assert.equal(f.refresh()?.highlight, 1);
    assert.equal(
      classifyMatrixNotification(f.mx, f.room, event, f.settings, f.directs)?.sound,
      true
    );
    f.settings.roomOverrides[f.room.roomId] = { regularMessages: 'notify_silent' };
    assert.equal(f.refresh()?.highlight, 1);
    f.directs.clear();
    assert.equal(f.refresh()?.highlight, 0);
    f.settings.roomOverrides[f.room.roomId] = { regularMessages: 'notify_loud' };
    assert.equal(f.refresh()?.highlight, 1);
    f.settings.roomOverrides[f.room.roomId] = { regularMessages: 'show_unread' };
    assert.deepEqual(f.refresh(), { roomId: f.room.roomId, total: 0, highlight: 0 });
  });
});

test('local keywords populate inbox and badge without any server notification; no double count', () => {
  const f = fixture([message('release')]);
  assert.equal(f.refresh()?.highlight, 1);
  f.state.total = 1;
  f.state.highlight = 1;
  assert.equal(f.refresh()?.total, 1);
  const records = getLocalNotifications(f.mx).getNotifications();
  assert.equal(records.length, 1);
  assert.equal(records[0].event.content.body, 'release');
  assert.equal(records[0].event.event_id, '$event');
});

test('decryption reveals local keyword pings even when encrypted-room defaults only show unread', async () => {
  const event = message('');
  event.event.type = EventType.RoomMessageEncrypted;
  event.event.content = { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'test' };
  const f = fixture([event], true);
  assert.equal(f.refresh()?.highlight, 0);
  assert.equal(getLocalNotifications(f.mx).getNotifications().length, 0);
  await event.attemptDecryption({
    decryptEvent: async () => ({
      clearEvent: {
        type: EventType.RoomMessage,
        content: { msgtype: 'm.text', body: 'release' },
      },
    }),
  } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
  assert.equal(f.refresh()?.highlight, 1);
  assert.equal(getLocalNotifications(f.mx).getNotifications().length, 1);
});

test('receipts, mutes and disabled keywords remove local pings despite stale server counters', () => {
  const f = fixture([message('release')]);
  f.state.total = 1;
  f.state.highlight = 1;
  f.refresh();
  f.settings.specials.keyword = 'disable';
  assert.equal(f.refresh()?.highlight, 0);
  assert.equal(getLocalNotifications(f.mx).getNotifications().length, 0);
  f.settings.specials.keyword = 'notify_loud';
  f.refresh();
  f.read.add('$event');
  assert.equal(f.refresh(), undefined);
  assert.equal(getLocalNotifications(f.mx).getNotifications().length, 0);
  f.read.clear();
  f.settings.roomOverrides[f.room.roomId] = { muted: true };
  assert.equal(f.refresh(), undefined);
});

test('unknown older history is retained without double counting locally classified messages', () => {
  const f = fixture([message('Hello')]);
  f.state.backToken = 'older';
  f.state.total = 3;
  f.directs.add(f.room.roomId);
  assert.deepEqual(f.refresh(), { roomId: f.room.roomId, total: 3, highlight: 3 });
});

test('server read receipts clear local inbox entries even before the timeline receipt arrives', () => {
  const f = fixture([message('release')]);
  const store = getLocalNotifications(f.mx);
  assert.equal(f.refresh()?.highlight, 1);
  store.rememberRead(f.room.roomId, '$event');
  assert.equal(f.refresh()?.highlight ?? 0, 0);
  assert.equal(store.getNotifications().length, 0);
  assert.equal(f.refresh()?.highlight ?? 0, 0);
});

test('new keyword edits on read messages produce one inbox entry; unchanged edits do not create unread', () => {
  const original = message('Hello', '$original');
  const edit = message('* release', '$edit');
  edit.event.origin_server_ts = 20;
  edit.event.content = {
    msgtype: 'm.text',
    body: '* release',
    'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
    'm.new_content': { msgtype: 'm.text', body: 'release' },
  };
  const f = fixture([original, edit]);
  f.read.add('$original');
  assert.equal(f.refresh()?.highlight, 1);
  assert.equal(getLocalNotifications(f.mx).getNotifications()[0].event.event_id, '$original');
  edit.event.content['m.new_content'].body = 'Hello again';
  assert.equal(f.refresh(), undefined);
});

test('unread keyword and explicit edit alerts survive cosmetic changes without notifying again', () => {
  [false, true].forEach((mention) => {
    const original = message('Hello', '$original');
    const events = [original];
    const f = fixture(events);
    f.read.add('$original');
    const edit = (id: string, ts: number, body: string, delta: boolean) =>
      new MatrixEvent({
        ...message(body, id).event,
        origin_server_ts: ts,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
          'm.mentions': mention && delta ? { user_ids: [userId] } : {},
          'm.new_content': {
            msgtype: 'm.text',
            body,
            'm.mentions': mention ? { user_ids: [userId] } : {},
          },
        },
      });
    const first = edit('$first', 20, mention ? 'Hi' : 'release', true);
    events.push(first);
    original.makeReplaced(first);
    assert.equal(f.refresh()?.highlight, 1);
    const typo = edit('$typo', 30, mention ? 'Hi!' : 'release!', false);
    events.push(typo);
    original.makeReplaced(typo);
    assert.equal(
      classifyMatrixNotification(f.mx, f.room, typo, f.settings, f.directs)?.desktopNotification,
      false
    );
    assert.equal(f.refresh()?.highlight, 1);
    assert.equal(
      getLocalNotifications(f.mx).getNotifications()[0].event.content.body,
      mention ? 'Hi!' : 'release!'
    );
    f.read.add('$first');
    assert.equal(f.refresh()?.highlight ?? 0, 0);
    f.read.delete('$first');
    const removed = edit('$removed', 40, 'Goodbye', false);
    removed.getContent()['m.new_content']['m.mentions'] = {};
    events.push(removed);
    original.makeReplaced(removed);
    assert.equal(f.refresh()?.highlight ?? 0, 0);
  });
});

test('thread mentions stay in the local inbox independently of main timeline coverage', () => {
  const root = message('Root', '$root');
  const f = fixture([root]);
  f.read.add('$root');
  f.accountData.set(
    EventType.FullyRead,
    new MatrixEvent({ type: EventType.FullyRead, content: { event_id: '$root' } })
  );
  f.state.threadTotal = 1;
  f.state.threadHighlight = 1;
  assert.equal(f.refresh()?.highlight, 1); // Unknown thread history is retained.
  const threadEvents: MatrixEvent[] = [];
  const thread = {
    id: '$root',
    initialEventsFetched: false,
    getEventReadUpTo: () => undefined,
    liveTimeline: { getEvents: () => threadEvents, getPaginationToken: () => null },
  } as unknown as Thread;
  f.threads.push(thread);
  assert.equal(f.refresh()?.highlight, 1); // An initializing empty timeline is not coverage.
  const reply = message('Hi', '$reply');
  reply.event.content = {
    msgtype: 'm.text',
    body: 'Hi',
    'm.mentions': { user_ids: [userId] },
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true },
  };
  threadEvents.push(reply);
  thread.initialEventsFetched = true;
  assert.equal(f.refresh()?.highlight, 1);
  assert.equal(getLocalNotifications(f.mx).getNotifications()[0].event.event_id, '$reply');
  f.read.add('$reply');
  assert.equal(f.refresh(), undefined); // A thread receipt clears stale server counts too.
});

test('room display names drive classification and invalidate cached outcomes when renamed', () => {
  const f = fixture([message('ChannelAlias')]);
  let name = 'ChannelAlias';
  f.room.getMember = (() => ({ rawDisplayName: name })) as unknown as typeof f.room.getMember;
  assert.equal(f.refresh()?.highlight, 1);
  name = 'DifferentAlias';
  assert.equal(f.refresh()?.highlight, 0);
});

test('cached outcomes and inbox objects refresh after content, preference or profile changes', () => {
  const event = message('release');
  const f = fixture([event]);
  f.refresh();
  const store = getLocalNotifications(f.mx);
  const snapshot = store.getSnapshot();
  f.refresh();
  assert.equal(store.getSnapshot(), snapshot);
  f.settings.specials.keyword = 'disable';
  assert.equal(f.refresh()?.highlight, 0);
  event.event.content = { msgtype: 'm.text', body: 'Newname' };
  assert.equal(f.refresh()?.highlight, 0);
  f.mx.getUser = (() => ({ displayName: 'Newname' })) as unknown as typeof f.mx.getUser;
  assert.equal(f.refresh()?.highlight, 1);
  event.event.content = { msgtype: 'm.text', body: 'Unrelated' };
  assert.equal(f.refresh()?.highlight, 0);
});

test('disabling special alerts does not suppress red badges for loud ordinary DMs', () => {
  const f = fixture([message('Hello')]);
  f.directs.add(f.room.roomId);
  Object.keys(f.settings.specials).forEach((kind) => {
    f.settings.specials[kind as keyof typeof f.settings.specials] = 'disable';
  });
  assert.equal(f.refresh()?.highlight, 1);
});

test('self messages and redactions do not create ping records', () => {
  const event = message('release');
  event.event.sender = userId;
  const f = fixture([event]);
  getLocalNotifications(f.mx).remember(f.room, event);
  assert.equal(f.refresh()?.highlight ?? 0, 0);
  event.event.sender = '@bob:example.org';
  f.refresh();
  event.event.unsigned = {
    redacted_because: {
      type: EventType.RoomRedaction,
      content: {},
      event_id: '$redaction',
      sender: '@bob:example.org',
      origin_server_ts: 20,
      unsigned: {},
    },
  };
  assert.equal(f.refresh()?.highlight ?? 0, 0);
  assert.equal(getLocalNotifications(f.mx).getNotifications().length, 0);
});
