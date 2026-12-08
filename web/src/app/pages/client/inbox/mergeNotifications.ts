import { ListedNotification, NotifiedMessage } from '../../../../backend/protocol.gen';

/** The message a notification is about: an edit stands for the message it edits. */
export const notifiedMessage = (notification: ListedNotification): string => {
  const event = notification.event as {
    event_id?: unknown;
    content?: { 'm.relates_to'?: { rel_type?: unknown; event_id?: unknown } };
  } | null;
  const relation = event?.content?.['m.relates_to'];
  const id =
    relation?.rel_type === 'm.replace' && typeof relation.event_id === 'string'
      ? relation.event_id
      : event?.event_id;
  return `${notification.roomId} ${typeof id === 'string' ? id : ''}`;
};

/**
 * The event a notification of the homeserver's list is (an edit's own, not
 * the message it edits, also where the row shows that message), with the
 * thread it is a reply in: what the backend is asked about to tell whether
 * it is still unread.
 */
export const notifiedSource = (notification: ListedNotification): NotifiedMessage | undefined => {
  const event = notification.event as {
    event_id?: unknown;
    content?: { 'm.relates_to'?: { rel_type?: unknown; event_id?: unknown } };
  } | null;
  if (typeof event?.event_id !== 'string') return undefined;
  const relation = event.content?.['m.relates_to'];
  const threadRootId =
    relation?.rel_type === 'm.thread' && typeof relation.event_id === 'string'
      ? relation.event_id
      : undefined;
  // An edit shown as the message it changed is asked about as the edit.
  const eventId = notification.notifiedEventId ?? event.event_id;
  return { roomId: notification.roomId, eventId, threadRootId };
};

/** A key for a notification's own event (`notifiedSource`). */
export const sourceKey = (message: NotifiedMessage): string =>
  `${message.roomId} ${message.eventId}`;

/**
 * The homeserver's rows with the ones read since it listed them marked
 * read: `readNow` holds the `sourceKey`s the rooms' counts no longer have
 * unread.
 */
export const markReadSince = (
  server: ListedNotification[],
  readNow: ReadonlySet<string>
): ListedNotification[] =>
  server.map((notification) => {
    if (notification.read) return notification;
    const source = notifiedSource(notification);
    return source && readNow.has(sourceKey(source))
      ? { ...notification, read: true }
      : notification;
  });

/**
 * The homeserver's unread notifications, with the messages this device's own
 * rules count that the homeserver's list does not have (a keyword, a name in
 * an encrypted room, a setting of this device): each message once, newest
 * first. The homeserver's list can name a message more than once (the
 * message and an edit of it, or the same entry twice); its newest row
 * stands for it. A message the homeserver's list says was read is not
 * listed from this device's count either, as v1.9.3 remembered it read.
 * `onlyHighlights` keeps only the local ones that ping; the backend lists
 * only the homeserver's rows that ping by this device's rules then.
 */
export const mergeNotifications = (
  server: ListedNotification[],
  local: ListedNotification[],
  onlyHighlights: boolean
): ListedNotification[] => {
  const rows = new Map<string, ListedNotification>();
  const read = new Set<string>();
  server.forEach((notification) => {
    const message = notifiedMessage(notification);
    if (notification.read) {
      read.add(message);
      return;
    }
    const kept = rows.get(message);
    if (!kept || kept.ts < notification.ts) rows.set(message, notification);
  });
  read.forEach((message) => rows.delete(message));
  local.forEach((notification) => {
    if (onlyHighlights && !notification.highlight) return;
    const message = notifiedMessage(notification);
    if (!rows.has(message) && !read.has(message)) rows.set(message, notification);
  });
  return [...rows.values()].sort((a, b) => b.ts - a.ts);
};

/**
 * What the backend answered about the homeserver's unread rows, and about
 * the rooms' counts as they were when it was asked (`listed` by room).
 */
export type StillUnreadAnswer = {
  /** The `sourceKey`s asked about. */
  asked: ReadonlySet<string>;
  /** Those of them no longer unread. */
  readNow: ReadonlySet<string>;
  listedAt: ReadonlyMap<string, number>;
};

/**
 * The homeserver's unread rows as checked against the rooms now: `read`
 * holds the `sourceKey`s the answer says were read, `unchecked` those whose
 * answer is not for its room's count as it is now (`listedNow`) or that
 * were not asked about yet. A row shows only once the backend has checked
 * it against what the room holds now: a row from a page fetched before, or
 * an answer from before the room changed, may be a message read or redacted
 * since. An unchecked row is left out, but it does not take this device's
 * own row of the message with it: that one is listed only while its room is
 * as it was listed (`listedSince`), so it is current, and the message keeps
 * its place while the homeserver's row is checked.
 */
export const checkedRows = (
  server: ListedNotification[],
  answer: StillUnreadAnswer | undefined,
  listedNow: ReadonlyMap<string, number>
): { read: Set<string>; unchecked: Set<string> } => {
  const read = new Set<string>();
  const unchecked = new Set<string>();
  server.forEach((notification) => {
    if (notification.read) return;
    const source = notifiedSource(notification);
    if (!source) return;
    const key = sourceKey(source);
    const checked =
      answer !== undefined &&
      answer.asked.has(key) &&
      answer.listedAt.get(source.roomId) === listedNow.get(source.roomId);
    if (!checked) unchecked.add(key);
    else if (answer.readNow.has(key)) read.add(key);
  });
  return { read, unchecked };
};

/** The homeserver's rows without the unchecked ones (`checkedRows`). */
export const withoutUnchecked = (
  server: ListedNotification[],
  unchecked: ReadonlySet<string>
): ListedNotification[] =>
  server.filter((notification) => {
    if (notification.read) return true;
    const source = notifiedSource(notification);
    return !source || !unchecked.has(sourceKey(source));
  });

/**
 * This device's own rows, only of rooms whose count is as it was when they
 * were listed (`listedAt`): the rows of a room that changed since wait for
 * the list to be fetched again.
 */
export const listedSince = (
  local: ListedNotification[],
  listedAt: ReadonlyMap<string, number>,
  listedNow: ReadonlyMap<string, number>
): ListedNotification[] =>
  local.filter(
    (notification) => listedAt.get(notification.roomId) === listedNow.get(notification.roomId)
  );

/** Who sent the event a notification is about. */
const senderOf = (notification: ListedNotification): string | undefined => {
  const event = notification.event as { sender?: unknown } | null;
  return typeof event?.sender === 'string' ? event.sender : undefined;
};

/**
 * The rows without those of senders the account ignores: a row listed
 * before the sender was ignored, by the homeserver or this device, goes
 * as soon as the ignore list says so.
 */
export const withoutIgnored = (
  rows: ListedNotification[],
  ignored: ReadonlySet<string>
): ListedNotification[] =>
  ignored.size === 0
    ? rows
    : rows.filter((notification) => {
        const sender = senderOf(notification);
        return !sender || !ignored.has(sender);
      });
