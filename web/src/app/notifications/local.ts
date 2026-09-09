import {
  Direction,
  EventType,
  INotification,
  MatrixClient,
  MatrixEvent,
  Room,
  NotificationCountType,
  RelationType,
} from 'matrix-js-sdk';
import { getMxIdLocalPart } from '../utils/matrix';
import { getEffectiveUnreadInfo, roomHaveUnread } from '../utils/room';
import { EventNotificationOutcome, NotificationSettings, NotificationTarget } from './types';
import { UnreadInfo } from '../../types/matrix/room';
import { classifyNotificationEvent } from './classifier';
import { getNotificationTraits, isNotificationEdit, shouldTrackNotificationEvent } from './matrix';
import { getPreviousNotificationContent } from './edit';
import { createRegularNotificationOutcome, resolveNotificationPolicy } from './policy';
import { getMatchedKeywords } from './matching';
import { hasExplicitUserMention } from './mentions';
import { createTimelineUnreadLookup } from './readLookup';

const notificationThreadId = (room: Room, event: MatrixEvent): string | undefined => {
  const source = isNotificationEdit(event)
    ? room.findEventById(event.getRelation()?.event_id ?? '') ?? event
    : event;
  if (source.getRelation()?.rel_type === RelationType.Thread) return source.getRelation()?.event_id;
  return source.isThreadRoot ? undefined : source.threadRootId;
};

const displayedContent = (room: Room, event: MatrixEvent) => {
  if (!isNotificationEdit(event)) return event.getContent();
  const original = room.findEventById(event.getRelation()?.event_id ?? '');
  return (original?.replacingEvent()?.getTs() ?? 0) >= event.getTs()
    ? original?.getContent()
    : event.getContent()['m.new_content'];
};

export const notificationTarget = (room: Room, directRooms: Set<string>): NotificationTarget => {
  if (directRooms.has(room.roomId)) return room.hasEncryptionStateEvent() ? 'encrypted_dm' : 'dm';
  return room.hasEncryptionStateEvent() ? 'encrypted_room' : 'room';
};

export const notificationClassificationKey = (
  mx: MatrixClient,
  room: Room,
  settings: NotificationSettings,
  directRooms: Set<string>
) => {
  const userId = mx.getUserId();
  const target = notificationTarget(room, directRooms);
  return JSON.stringify([
    userId,
    userId ? mx.getUser(userId)?.displayName : undefined,
    target,
    resolveNotificationPolicy(settings, room.roomId, target),
    settings.specials,
    settings.keywords,
    settings.keywordMatchMode,
  ]);
};

export const classifyMatrixNotification = (
  mx: MatrixClient,
  room: Room,
  event: MatrixEvent,
  settings: NotificationSettings,
  directRooms: Set<string>,
  purpose: 'delivery' | 'unread' = 'delivery'
) => {
  const myUserId = mx.getUserId();
  if (
    !shouldTrackNotificationEvent(event, myUserId, purpose === 'unread') ||
    event.getType() === EventType.RoomMessageEncrypted
  )
    return undefined;
  if (isNotificationEdit(event)) {
    const original = room.findEventById(event.getRelation()?.event_id ?? '');
    if (
      original &&
      (original.isRedacted() ||
        original.getSender() !== event.getSender() ||
        (purpose === 'delivery' && (original.replacingEvent()?.getTs() ?? 0) > event.getTs()))
    )
      return undefined;
  }
  const previousContent = isNotificationEdit(event)
    ? getPreviousNotificationContent(room, event, purpose === 'unread')
    : undefined;
  const traits = getNotificationTraits({
    content: event.getContent(),
    myUserId,
    displayName: myUserId ? mx.getUser(myUserId)?.displayName : undefined,
    username: getMxIdLocalPart(myUserId ?? ''),
    keywords: settings.keywords,
    keywordMatchMode: settings.keywordMatchMode,
    isRegularMessage: true,
    isEdit: isNotificationEdit(event),
    previousContent,
  });
  if (purpose === 'unread' && isNotificationEdit(event)) {
    // Retain an introduction until it is read or removed, even after cosmetic
    // edits. Delivery still considers only the newest edit's own delta.
    const current = displayedContent(room, event) ?? {};
    traits.userMention &&= !!myUserId && hasExplicitUserMention(current, myUserId);
    traits.roomMention &&= current['m.mentions']?.room === true;
    if (traits.keywordMatch) {
      const previous = new Set(
        previousContent
          ? getMatchedKeywords(previousContent, settings.keywords, settings.keywordMatchMode)
          : []
      );
      const introduced = getMatchedKeywords(
        event.getContent()['m.new_content'],
        settings.keywords,
        settings.keywordMatchMode
      ).filter((word) => !previous.has(word));
      const retained = getMatchedKeywords(current, settings.keywords, settings.keywordMatchMode);
      traits.keywordMatch = introduced.some((word) => retained.includes(word));
    }
  }
  return classifyNotificationEvent(
    settings,
    room.roomId,
    notificationTarget(room, directRooms),
    traits
  );
};

export const isLocallyUnread = (room: Room, event: MatrixEvent, userId: string): boolean => {
  const id = event.getId();
  if (!id || event.isRedacted() || room.hasUserReadEvent(userId, id)) return false;
  if (notificationThreadId(room, event)) return true; // Thread receipts are handled by the SDK above.
  const fullyRead = room.accountData.get(EventType.FullyRead)?.getContent().event_id;
  if (!fullyRead) return true;
  if (fullyRead === id) return false;
  const order = room.compareEventOrdering(fullyRead, id);
  if (order !== null) return order < 0;
  // Retained unread events can outlive the SDK's timeline window.
  const readEvent = room.findEventById(fullyRead);
  return !readEvent || readEvent.getTs() < event.getTs();
};

export const notificationFromEvent = (
  room: Room,
  event: MatrixEvent,
  ping: boolean
): INotification => {
  const edit = isNotificationEdit(event);
  const id = (edit ? event.getRelation()?.event_id : event.getId()) ?? event.getId() ?? '';
  return {
    room_id: room.roomId,
    ts: event.getTs(),
    read: false,
    actions: ['notify', { set_tweak: 'highlight', value: ping }],
    event: {
      ...event.event,
      event_id: id,
      room_id: room.roomId,
      type: event.getType(),
      content: displayedContent(room, event),
    },
  } as INotification;
};

/** In-memory pointers only. Decrypted content is never written to account data or storage. */
class LocalNotifications {
  private observed = new Map<string, { fullyRead: unknown; events: WeakSet<MatrixEvent> }>();

  private events = new Map<string, Map<string, MatrixEvent>>();

  private rooms = new Map<string, INotification[]>();

  private serverRead = new Map<string, Set<string>>();

  private listeners = new Set<() => void>();

  private roomListeners = new Set<(roomId: string, unread?: UnreadInfo) => void>();

  private classifications = new WeakMap<
    MatrixEvent,
    {
      key: string;
      content: unknown;
      body: unknown;
      formatted: unknown;
      format: unknown;
      type: string;
      mentions: string;
      outcome: EventNotificationOutcome | undefined;
    }
  >();

  private rendered = new WeakMap<MatrixEvent, INotification>();

  private sources = new WeakMap<INotification, MatrixEvent>();

  private snapshot: INotification[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  subscribeRoom = (listener: (roomId: string, unread?: UnreadInfo) => void) => {
    this.roomListeners.add(listener);
    return () => {
      this.roomListeners.delete(listener);
    };
  };

  getNotifications = () => this.snapshot;

  source(notification: INotification) {
    return this.sources.get(notification);
  }

  classify(
    mx: MatrixClient,
    room: Room,
    event: MatrixEvent,
    settings: NotificationSettings,
    directRooms: Set<string>,
    key: string
  ) {
    const content = event.getContent();
    const mentions = JSON.stringify(content['m.mentions']);
    const cached = this.classifications.get(event);
    if (
      !isNotificationEdit(event) &&
      cached?.key === key &&
      cached.content === content &&
      cached.body === content.body &&
      cached.formatted === content.formatted_body &&
      cached.format === content.format &&
      cached.type === event.getType() &&
      cached.mentions === mentions
    )
      return cached.outcome;
    const outcome = classifyMatrixNotification(mx, room, event, settings, directRooms, 'unread');
    this.classifications.set(event, {
      key,
      content,
      body: content.body,
      formatted: content.formatted_body,
      format: content.format,
      type: event.getType(),
      mentions,
      outcome,
    });
    return outcome;
  }

  notification(room: Room, event: MatrixEvent, ping: boolean) {
    const cached = this.rendered.get(event);
    if (
      cached &&
      cached.event.content === displayedContent(room, event) &&
      cached.event.type === event.getType() &&
      (cached.actions[1] as { value: boolean }).value === ping
    )
      return cached;
    const notification = notificationFromEvent(room, event, ping);
    this.rendered.set(event, notification);
    this.sources.set(notification, event);
    return notification;
  }

  publishUnread(roomId: string, unread?: UnreadInfo) {
    this.roomListeners.forEach((listener) => listener(roomId, unread));
  }

  rememberRead(roomId: string, eventId: string) {
    const ids = this.serverRead.get(roomId) ?? new Set<string>();
    ids.add(eventId);
    this.serverRead.set(roomId, ids);
  }

  isRead(roomId: string, eventId: string) {
    return this.serverRead.get(roomId)?.has(eventId) ?? false;
  }

  getEvents(roomId: string) {
    return this.events.get(roomId) ?? new Map<string, MatrixEvent>();
  }

  remember(room: Room, event: MatrixEvent) {
    const id = event.getId();
    if (!id) return;
    const events = this.getEvents(room.roomId);
    events.set(id, event);
    this.events.set(room.roomId, events);
  }

  observeTimeline(room: Room, event: MatrixEvent, unread: (event: MatrixEvent) => boolean) {
    const fullyRead = room.accountData.get(EventType.FullyRead)?.getContent().event_id;
    let observed = this.observed.get(room.roomId);
    if (!observed || observed.fullyRead !== fullyRead) {
      observed = { fullyRead, events: new WeakSet() };
      this.observed.set(room.roomId, observed);
    }
    if (observed.events.has(event)) return;
    observed.events.add(event);
    if (unread(event)) this.remember(room, event);
  }

  publish(roomId: string, notifications: INotification[]) {
    const previous = this.rooms.get(roomId) ?? [];
    if (
      previous.length === notifications.length &&
      previous.every((item, i) => item === notifications[i])
    )
      return;
    this.rooms.set(roomId, notifications);
    this.snapshot = [...this.rooms.values()].flat();
    this.listeners.forEach((listener) => listener());
  }

  remove(roomId: string) {
    this.observed.delete(roomId);
    this.events.delete(roomId);
    this.serverRead.delete(roomId);
    this.publish(roomId, []);
    this.rooms.delete(roomId);
    this.publishUnread(roomId);
  }
}
const stores = new WeakMap<MatrixClient, LocalNotifications>();
export const getLocalNotifications = (mx: MatrixClient): LocalNotifications => {
  let store = stores.get(mx);
  if (!store) {
    store = new LocalNotifications();
    stores.set(mx, store);
  }
  return store;
};

export const refreshLocalNotifications = (
  mx: MatrixClient,
  room: Room,
  settings: NotificationSettings,
  directRooms: Set<string>
) => {
  const store = getLocalNotifications(mx);
  const userId = mx.getUserId();
  const policy = resolveNotificationPolicy(
    settings,
    room.roomId,
    notificationTarget(room, directRooms)
  );
  if (!userId || policy.muted || room.getMyMembership() !== 'join') {
    store.remove(room.roomId);
    return undefined;
  }
  const liveTimeline = room.getLiveTimeline();
  const liveEvents = liveTimeline.getEvents();
  const unreadEvent = createTimelineUnreadLookup(room, userId,
    (event) => shouldTrackNotificationEvent(event, userId, true),
    (event) => isLocallyUnread(room, event, userId));
  const readIds = [
    room.getEventReadUpTo(userId),
    room.accountData.get(EventType.FullyRead)?.getContent().event_id,
  ];
  const coversUnread =
    !liveTimeline.getPaginationToken(Direction.Backward) ||
    readIds.some((id) => id && liveEvents.some((event) => event.getId() === id));
  liveEvents.forEach((event) => {
    if (shouldTrackNotificationEvent(event, userId, true)) store.observeTimeline(room, event, unreadEvent);
  });
  const coveredThreads = new Set<string>();
  room.getThreads().forEach((thread) => {
    const timeline = thread.liveTimeline;
    const events = timeline.getEvents();
    const readId = thread.getEventReadUpTo(userId);
    if (
      thread.initialEventsFetched &&
      (!timeline.getPaginationToken(Direction.Backward) ||
        events.some((event) => event.getId() === readId)) &&
      !events.some((event) => event.getType() === EventType.RoomMessageEncrypted)
    )
      coveredThreads.add(thread.id);
    events.forEach((event) => {
      if (shouldTrackNotificationEvent(event, userId, true)) store.observeTimeline(room, event, unreadEvent);
    });
  });
  const classificationKey = notificationClassificationKey(mx, room, settings, directRooms);
  const records = new Map<string, INotification>();
  let knownServerTotal = 0;
  let knownServerHighlight = 0;
  let knownThreadTotal = 0;
  let knownThreadHighlight = 0;
  let anyUnread = false;
  let unknownContent = false;
  store.getEvents(room.roomId).forEach((event, id, events) => {
    if (
      !shouldTrackNotificationEvent(event, userId, true) ||
      store.isRead(room.roomId, id) ||
      !unreadEvent(event)
    ) {
      events.delete(id);
      return;
    }
    const outcome = store.classify(mx, room, event, settings, directRooms, classificationKey);
    // Keep unknown ciphertext as unknown; it will be reclassified on decryption.
    if (!outcome) {
      unknownContent ||=
        event.getType() === EventType.RoomMessageEncrypted && !notificationThreadId(room, event);
      anyUnread ||=
        event.getType() === EventType.RoomMessageEncrypted && !isNotificationEdit(event);
      return;
    }
    anyUnread ||= outcome.showRoomUnread;
    const push = mx.getPushActionsForEvent(event);
    if (!isNotificationEdit(event)) {
      const threadId = notificationThreadId(room, event);
      if (threadId) {
        if (!coveredThreads.has(threadId)) {
          if (push?.notify) knownThreadTotal += 1;
          if (push?.tweaks?.highlight) knownThreadHighlight += 1;
        }
      } else {
        if (push?.notify) knownServerTotal += 1;
        if (push?.tweaks?.highlight) knownServerHighlight += 1;
      }
    }
    if (!outcome.showRoomBadge) return;
    const notification = store.notification(room, event, outcome.showRoomPing);
    const previous = records.get(notification.event.event_id);
    if (!previous || previous.ts <= notification.ts)
      records.set(notification.event.event_id, notification);
  });
  const notifications = [...records.values()].sort((a, b) => b.ts - a.ts);
  store.publish(room.roomId, notifications);
  const server = getEffectiveUnreadInfo(mx, room);
  const mainTotal = room.getRoomUnreadNotificationCount(NotificationCountType.Total);
  const mainHighlight = room.getRoomUnreadNotificationCount(NotificationCountType.Highlight);
  let threadTotal = room.getUnreadNotificationCount(NotificationCountType.Total) - mainTotal;
  let threadHighlight =
    room.getUnreadNotificationCount(NotificationCountType.Highlight) - mainHighlight;
  coveredThreads.forEach((threadId) => {
    threadTotal -= room.getThreadUnreadNotificationCount(threadId, NotificationCountType.Total);
    threadHighlight -= room.getThreadUnreadNotificationCount(
      threadId,
      NotificationCountType.Highlight
    );
  });
  // Server counts are only a fallback for history not available locally, never the
  // source of truth for content we can classify (particularly encrypted content).
  const useFallback = !coversUnread || unknownContent;
  const unknownTotal =
    (useFallback && server ? Math.max(0, mainTotal - knownServerTotal) : 0) +
    Math.max(0, threadTotal - knownThreadTotal);
  const unknownHighlight =
    (useFallback && server ? Math.max(0, mainHighlight - knownServerHighlight) : 0) +
    Math.max(0, threadHighlight - knownThreadHighlight);
  const regular = createRegularNotificationOutcome(policy.regularMessages);
  if (regular.sound || (directRooms.has(room.roomId) && regular.showRoomBadge))
    regular.showRoomPing = true;
  const specialsEnabled = policy.specialMessages
    ? policy.specialMessages !== 'disable'
    : Object.values(settings.specials).some((level) => level !== 'disable');
  const fallbackHighlight = Math.max(
    regular.showRoomPing ? unknownTotal : 0,
    specialsEnabled ? unknownHighlight : 0
  );
  const total =
    notifications.length + Math.max(regular.showRoomBadge ? unknownTotal : 0, fallbackHighlight);
  const highlight =
    notifications.filter((item) => (item.actions[1] as { value: boolean }).value).length +
    fallbackHighlight;
  const unread =
    total || anyUnread || roomHaveUnread(mx, room)
      ? { roomId: room.roomId, total, highlight }
      : undefined;
  store.publishUnread(room.roomId, unread);
  return unread;
};
