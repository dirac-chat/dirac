import assert from 'node:assert/strict';
import test from 'node:test';
import { EventType, MatrixClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import {
  getEffectiveUnreadInfo,
  getEventDisplayBody,
  isNotificationEvent,
  roomHaveUnread,
} from './room';

const createMessageEvent = (eventId: string) =>
  ({
    getType: () => EventType.RoomMessage,
    getId: () => eventId,
    isRedacted: () => false,
    getRelation: () => undefined,
    getWireContent: () => ({}),
  } as unknown as MatrixEvent);

const createEncryptedEvent = (
  eventId: string,
  relation?: {
    rel_type?: string;
    is_falling_back?: boolean;
  }
) =>
  ({
    getType: () => EventType.RoomMessageEncrypted,
    getId: () => eventId,
    isRedacted: () => false,
    getRelation: () => undefined,
    getWireContent: () =>
      relation
        ? {
            'm.relates_to': relation,
          }
        : {},
  } as unknown as MatrixEvent);

test('roomHaveUnread treats fully_read marker at the latest message as read', () => {
  const eventId = '$latest';
  const room = {
    accountData: new Map([
      [
        EventType.FullyRead,
        {
          getContent: () => ({ event_id: eventId }),
        },
      ],
    ]),
    compareEventOrdering: () => 0,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent(eventId)],
    }),
    hasUserReadEvent: () => false,
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.equal(roomHaveUnread(mx, room), false);
});

test('roomHaveUnread treats later fully_read markers as read', () => {
  const room = {
    accountData: new Map([
      [
        EventType.FullyRead,
        {
          getContent: () => ({ event_id: '$later' }),
        },
      ],
    ]),
    compareEventOrdering: () => 1,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent('$older')],
    }),
    hasUserReadEvent: () => false,
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.equal(roomHaveUnread(mx, room), false);
});

test('roomHaveUnread still reports unread when no receipt or fully_read marker covers the event', () => {
  const room = {
    accountData: new Map(),
    compareEventOrdering: () => null,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent('$latest')],
    }),
    hasUserReadEvent: () => false,
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.equal(roomHaveUnread(mx, room), true);
});

test('getEffectiveUnreadInfo ignores stale unread counts once fully_read covers the latest message', () => {
  const eventId = '$latest';
  const room = {
    accountData: new Map([
      [
        EventType.FullyRead,
        {
          getContent: () => ({ event_id: eventId }),
        },
      ],
    ]),
    compareEventOrdering: () => 0,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent(eventId)],
    }),
    getUnreadNotificationCount: () => 1,
    hasUserReadEvent: () => false,
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.equal(getEffectiveUnreadInfo(mx, room), undefined);
});

test('getEffectiveUnreadInfo keeps unread counts when there is no fully_read marker', () => {
  const room = {
    accountData: new Map(),
    compareEventOrdering: () => null,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent('$latest')],
    }),
    getUnreadNotificationCount: () => 2,
    hasUserReadEvent: () => false,
    roomId: '!room:test',
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.deepEqual(getEffectiveUnreadInfo(mx, room), {
    roomId: '!room:test',
    highlight: 2,
    total: 2,
  });
});

test('getEffectiveUnreadInfo keeps unread counts when fully_read ordering is unknown', () => {
  const room = {
    accountData: new Map([
      [
        EventType.FullyRead,
        {
          getContent: () => ({ event_id: '$somewhere' }),
        },
      ],
    ]),
    compareEventOrdering: () => null,
    getLiveTimeline: () => ({
      getEvents: () => [createMessageEvent('$latest')],
    }),
    getUnreadNotificationCount: () => 1,
    hasUserReadEvent: () => false,
    roomId: '!room:test',
  } as unknown as Room;
  const mx = {
    getUserId: () => '@me:test',
  } as MatrixClient;

  assert.deepEqual(getEffectiveUnreadInfo(mx, room), {
    roomId: '!room:test',
    highlight: 1,
    total: 1,
  });
});

test('isNotificationEvent ignores encrypted reaction relations before decryption', () => {
  const mEvent = createEncryptedEvent('$reaction', {
    rel_type: RelationType.Annotation,
  });

  assert.equal(isNotificationEvent(mEvent), false);
});

test('isNotificationEvent ignores encrypted thread fallback events', () => {
  const mEvent = createEncryptedEvent('$thread-fallback', {
    rel_type: RelationType.Thread,
    is_falling_back: true,
  });

  assert.equal(isNotificationEvent(mEvent), false);
});

test('isNotificationEvent keeps encrypted room messages without relations', () => {
  const mEvent = createEncryptedEvent('$message');

  assert.equal(isNotificationEvent(mEvent), true);
});

test("a poll's end reads as its text, also without a body", () => {
  assert.equal(
    getEventDisplayBody('org.matrix.msc3381.poll.end', {
      'org.matrix.msc1767.text': 'Where to? (poll ended)',
      body: 'Where to? (poll ended)',
    }),
    'Where to? (poll ended)'
  );
  assert.equal(
    getEventDisplayBody('org.matrix.msc3381.poll.end', {
      'org.matrix.msc1767.text': 'The poll has ended. Top answer: North',
    }),
    'The poll has ended. Top answer: North'
  );
  assert.equal(getEventDisplayBody('m.poll.end', {}), 'Poll ended');
});
