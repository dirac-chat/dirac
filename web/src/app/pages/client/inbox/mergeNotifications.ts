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
    origin_server_ts?: unknown;
    content?: { 'm.relates_to'?: { rel_type?: unknown; event_id?: unknown } };
  } | null;
  if (typeof event?.event_id !== 'string') return undefined;
  const relation = event.content?.['m.relates_to'];
  const threadRootId =
    relation?.rel_type === 'm.thread' && typeof relation.event_id === 'string'
      ? relation.event_id
      : undefined;
  // An edit shown as the message it changed is asked about as the edit.
  const edit = notification.notifiedEventId;
  // The time of the event asked about: an edit's own is not in the row.
  const sent =
    edit === undefined && typeof event.origin_server_ts === 'number'
      ? event.origin_server_ts
      : undefined;
  return { roomId: notification.roomId, eventId: edit ?? event.event_id, threadRootId, sent };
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
 * The homeserver's unread rows under their last check: `read` holds the
 * `sourceKey`s the answer says were read, `unchecked` those it was not asked
 * about (a page fetched since: not shown before, so it waits for its first
 * check), and `stale` those checked before their room last changed
 * (`listedNow`). A stale row stays as its last check left it while it is
 * checked again: it leaves only when an answer says it was read (a read, a
 * redaction), never because the room moved.
 */
export const checkedRows = (
  server: ListedNotification[],
  answer: StillUnreadAnswer | undefined,
  listedNow: ReadonlyMap<string, number>
): { read: Set<string>; unchecked: Set<string>; stale: Set<string> } => {
  const read = new Set<string>();
  const unchecked = new Set<string>();
  const stale = new Set<string>();
  server.forEach((notification) => {
    if (notification.read) return;
    const source = notifiedSource(notification);
    if (!source) return;
    const key = sourceKey(source);
    if (answer === undefined || !answer.asked.has(key)) {
      unchecked.add(key);
      return;
    }
    if (answer.readNow.has(key)) read.add(key);
    if (answer.listedAt.get(source.roomId) !== listedNow.get(source.roomId)) stale.add(key);
  });
  return { read, unchecked, stale };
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

/** A run of neighboring rows of one room, as the inbox shows it. */
export type GroupOfRows = { roomId: string; eventIds: string[] };

/**
 * A key for each group that stays with it while the list changes around it:
 * a group keeps the key of the group its rows were in before (`previous`, by
 * `${roomId} ${eventId}`), whatever came, went or moved above it or inside
 * it. A new group is keyed by its room, or by its room and first row when
 * another group of the room holds that key. Returns the keys and the map to
 * pass as `previous` next time.
 */
export const groupKeys = (
  groups: GroupOfRows[],
  previous: ReadonlyMap<string, string>
): { keys: string[]; byRow: Map<string, string> } => {
  const used = new Set<string>();
  const keys: (string | undefined)[] = groups.map((group) => {
    const inherited = group.eventIds
      .map((eventId) => previous.get(`${group.roomId} ${eventId}`))
      .find((key) => key !== undefined && !used.has(key));
    if (inherited !== undefined) used.add(inherited);
    return inherited;
  });
  groups.forEach((group, index) => {
    if (keys[index] !== undefined) return;
    let key = used.has(group.roomId) ? `${group.roomId} ${group.eventIds[0] ?? ''}` : group.roomId;
    for (let n = 1; used.has(key); n += 1) key = `${group.roomId} ${group.eventIds[0] ?? ''} ${n}`;
    used.add(key);
    keys[index] = key;
  });
  const byRow = new Map<string, string>();
  groups.forEach((group, index) =>
    group.eventIds.forEach((eventId) =>
      byRow.set(`${group.roomId} ${eventId}`, keys[index] as string)
    )
  );
  return { keys: keys as string[], byRow };
};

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
