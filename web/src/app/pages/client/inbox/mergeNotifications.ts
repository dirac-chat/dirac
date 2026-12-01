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
 * first. `onlyHighlights` keeps only the local ones that ping; the
 * homeserver's list is asked for highlights already.
 */
export const mergeNotifications = (
  server: ListedNotification[],
  local: ListedNotification[],
  onlyHighlights: boolean
): ListedNotification[] => {
  const seen = new Set(server.map(notifiedMessage));
  const added = local.filter((notification) => {
    if (onlyHighlights && !notification.highlight) return false;
    const message = notifiedMessage(notification);
    if (seen.has(message)) return false;
    seen.add(message);
    return true;
  });
  return [...server, ...added].sort((a, b) => b.ts - a.ts);
};
