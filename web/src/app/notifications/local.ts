import {
  Direction,
  EventType,
  INotification,
  MatrixClient,
  MatrixEvent,
  Room,
} from 'matrix-js-sdk';
import { getMxIdLocalPart } from '../utils/matrix';
import { getEffectiveUnreadInfo, roomHaveUnread } from '../utils/room';
import { NotificationSettings, NotificationTarget } from './types';
import { classifyNotificationEvent } from './classifier';
import { getNotificationTraits, isNotificationEdit, shouldTrackNotificationEvent } from './matrix';
import { getPreviousNotificationContent } from './edit';
import { createRegularNotificationOutcome, resolveNotificationPolicy } from './policy';

export const notificationTarget = (room: Room, directRooms: Set<string>): NotificationTarget => {
  if (directRooms.has(room.roomId)) return room.hasEncryptionStateEvent() ? 'encrypted_dm' : 'dm';
  return room.hasEncryptionStateEvent() ? 'encrypted_room' : 'room';
};

export const classifyMatrixNotification = (
  mx: MatrixClient,
  room: Room,
  event: MatrixEvent,
  settings: NotificationSettings,
  directRooms: Set<string>
) => {
  const myUserId = mx.getUserId();
  if (
    !shouldTrackNotificationEvent(event, myUserId) ||
    event.getType() === EventType.RoomMessageEncrypted
  )
    return undefined;
  if (isNotificationEdit(event)) {
    const original = room.findEventById(event.getRelation()?.event_id ?? '');
    if (
      original &&
      (original.isRedacted() ||
        original.getSender() !== event.getSender() ||
        (original.replacingEvent()?.getTs() ?? 0) > event.getTs())
    )
      return undefined;
  }
  return classifyNotificationEvent(
    settings,
    room.roomId,
    notificationTarget(room, directRooms),
    getNotificationTraits({
      content: event.getContent(),
      myUserId,
      displayName: myUserId ? mx.getUser(myUserId)?.displayName : undefined,
      username: getMxIdLocalPart(myUserId ?? ''),
      keywords: settings.keywords,
      keywordMatchMode: settings.keywordMatchMode,
      isRegularMessage: true,
      isEdit: isNotificationEdit(event),
      previousContent: isNotificationEdit(event)
        ? getPreviousNotificationContent(room, event)
        : undefined,
    })
  );
};

export const isLocallyUnread = (room: Room, event: MatrixEvent, userId: string): boolean => {
  const id = event.getId();
  if (!id || event.isRedacted() || room.hasUserReadEvent(userId, id)) return false;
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
      content: edit ? event.getContent()['m.new_content'] : event.getContent(),
    },
  } as INotification;
};

/** In-memory pointers only. Decrypted content is never written to account data or storage. */
class LocalNotifications {
  private events = new Map<string, Map<string, MatrixEvent>>();

  private rooms = new Map<string, INotification[]>();

  private serverRead = new Map<string, Set<string>>();

  private listeners = new Set<() => void>();

  private roomListeners = new Set<(roomId: string) => void>();

  private snapshot: INotification[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  subscribeRoom = (listener: (roomId: string) => void) => {
    this.roomListeners.add(listener);
    return () => {
      this.roomListeners.delete(listener);
    };
  };

  getNotifications = () => this.snapshot;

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

  publish(roomId: string, notifications: INotification[]) {
    const previous = this.rooms.get(roomId) ?? [];
    const fingerprint = (items: INotification[]) =>
      JSON.stringify(
        items.map((item) => [item.event.event_id, item.ts, item.actions, item.event.content])
      );
    if (fingerprint(previous) === fingerprint(notifications)) return;
    this.rooms.set(roomId, notifications);
    this.snapshot = [...this.rooms.values()].flat();
    this.listeners.forEach((listener) => listener());
    this.roomListeners.forEach((listener) => listener(roomId));
  }

  remove(roomId: string) {
    this.events.delete(roomId);
    this.serverRead.delete(roomId);
    this.publish(roomId, []);
    this.rooms.delete(roomId);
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
  const readIds = [
    room.getEventReadUpTo(userId),
    room.accountData.get(EventType.FullyRead)?.getContent().event_id,
  ];
  const coversUnread =
    !liveTimeline.getPaginationToken(Direction.Backward) ||
    readIds.some((id) => id && liveEvents.some((event) => event.getId() === id));
  liveEvents.forEach((event) => {
    if (shouldTrackNotificationEvent(event, userId)) store.remember(room, event);
  });
  const records = new Map<string, INotification>();
  let knownServerTotal = 0;
  let knownServerHighlight = 0;
  let anyUnread = false;
  let unknownContent = false;
  store.getEvents(room.roomId).forEach((event, id, events) => {
    if (
      !shouldTrackNotificationEvent(event, userId) ||
      store.isRead(room.roomId, id) ||
      !isLocallyUnread(room, event, userId)
    ) {
      events.delete(id);
      return;
    }
    const outcome = classifyMatrixNotification(mx, room, event, settings, directRooms);
    // Keep unknown ciphertext as unknown; it will be reclassified on decryption.
    if (!outcome) {
      unknownContent ||= event.getType() === EventType.RoomMessageEncrypted;
      anyUnread ||=
        event.getType() === EventType.RoomMessageEncrypted && !isNotificationEdit(event);
      return;
    }
    anyUnread ||= outcome.showRoomUnread;
    const push = mx.getPushActionsForEvent(event);
    if (push?.notify && !isNotificationEdit(event)) knownServerTotal += 1;
    if (push?.tweaks?.highlight && !isNotificationEdit(event)) knownServerHighlight += 1;
    if (!outcome.showRoomBadge) return;
    const notification = notificationFromEvent(room, event, outcome.showRoomPing);
    const previous = records.get(notification.event.event_id);
    if (!previous || previous.ts <= notification.ts)
      records.set(notification.event.event_id, notification);
  });
  const notifications = [...records.values()].sort((a, b) => b.ts - a.ts);
  store.publish(room.roomId, notifications);
  const server = getEffectiveUnreadInfo(mx, room);
  // Server counts are only a fallback for history not available locally, never the
  // source of truth for content we can classify (particularly encrypted content).
  const useFallback = !coversUnread || unknownContent;
  const unknownTotal = useFallback ? Math.max(0, (server?.total ?? 0) - knownServerTotal) : 0;
  const unknownHighlight = useFallback
    ? Math.max(0, (server?.highlight ?? 0) - knownServerHighlight)
    : 0;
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
  return total || anyUnread || roomHaveUnread(mx, room)
    ? { roomId: room.roomId, total, highlight }
    : undefined;
};
