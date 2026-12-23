import { ListedNotification, NotificationsPage } from '../../../../backend/protocol.gen';
import { notifiedMessage, notifiedSource, sourceKey } from './mergeNotifications';
import { keepListedTail, nextNotificationCursor } from './pagination';

/** What was read of the homeserver's list of notifications, page by page. */
export type ServerList = {
  /** Newest first: what the pages read brought, then what older pages had brought before. */
  rows: ListedNotification[];
  /** How many of the rows the pages read since the first one brought. */
  read: number;
  /** Where the next page starts; none at the end. */
  next?: string;
  /** The cursors the pages were read from. */
  used: string[];
  /** The last page had nothing unread: what is older was read long ago. */
  readBelow: boolean;
  /** The homeserver keeps no such list. */
  unsupported?: true;
  /** The read of the next page, while it runs or after it failed. */
  more?: { problem?: string };
};

export const UNSUPPORTED: ServerList = {
  rows: [],
  read: 0,
  used: [],
  readBelow: true,
  unsupported: true,
};

const rowKey = (row: ListedNotification): string => {
  const source = notifiedSource(row);
  return source ? sourceKey(source) : notifiedMessage(row);
};

const allRead = (page: NotificationsPage): boolean => page.notifications.every((row) => row.read);

/** The list once its first page was read, for the first time or again. */
export const withFirstPage = (
  last: ServerList | undefined,
  page: NotificationsPage
): ServerList => {
  const next = nextNotificationCursor(page.nextToken, []);
  return {
    rows: keepListedTail(page.notifications, last?.rows ?? [], next !== undefined, rowKey),
    read: page.notifications.length,
    next,
    used: [],
    readBelow: allRead(page),
  };
};

/** The list with the page read from `since`. */
export const withNextPage = (
  last: ServerList,
  page: NotificationsPage,
  since: string
): ServerList => {
  // The first page was read again meanwhile, and the list goes on elsewhere.
  if (last.next !== since) return { ...last, more: undefined };
  const used = [...last.used, since];
  const next = nextNotificationCursor(page.nextToken, used);
  const read = [...last.rows.slice(0, last.read), ...page.notifications];
  return {
    rows: keepListedTail(read, last.rows, next !== undefined, rowKey),
    read: read.length,
    next,
    used,
    readBelow: allRead(page),
  };
};

export const isReadingMore = (list: ServerList | undefined): boolean =>
  list?.more !== undefined && list.more.problem === undefined;

/** Whether a further page can bring something unread. */
export const goesOn = (list: ServerList | undefined): boolean =>
  list !== undefined && list.next !== undefined && !list.readBelow;

/** An event of the room's state, such as an invitation, is no message. */
export const isMessage = ({ event }: ListedNotification): boolean =>
  typeof event === 'object' &&
  event !== null &&
  (event as { state_key?: unknown }).state_key === undefined;
