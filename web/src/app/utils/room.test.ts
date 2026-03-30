import assert from 'node:assert/strict';
import test from 'node:test';
import { EventType, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { getEffectiveUnreadInfo, roomHaveUnread } from './room';

const createMessageEvent = (eventId: string) =>
  ({
    getType: () => EventType.RoomMessage,
    getId: () => eventId,
    isRedacted: () => false,
    getRelation: () => undefined,
  }) as unknown as MatrixEvent;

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
