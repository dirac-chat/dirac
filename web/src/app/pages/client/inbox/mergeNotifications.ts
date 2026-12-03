import { ListedNotification } from '../../../../backend/protocol.gen';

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
