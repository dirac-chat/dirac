import { EventItem, JsonValue, TimelineItem } from '../../../backend/protocol.gen';
import { inSameDay, minuteDifference } from '../../utils/time';

/** One event as the timeline shows it, with what goes above it. */
export type TimelineRow = {
  item: EventItem;
  /** The row continues the message above it: no avatar, name or time. */
  collapse: boolean;
  /** A date line goes above the row. */
  dayDivider: boolean;
  /** The "New Messages" line goes above the row. */
  newDivider: boolean;
};

export type RowOptions = {
  /** Also show events that are normally left out. */
  showHidden: boolean;
  hideMembershipEvents: boolean;
  hideNickAvatarEvents: boolean;
  /**
   * Whether this device kept the text of a deleted message: such a message
   * keeps its row, from which the text can be shown again.
   */
  keptDeleted?: (eventId: string) => boolean;
};

/** State events that are shown without `showHidden`. */
const SHOWN_STATE = new Set([
  'm.room.name',
  'm.room.topic',
  'm.room.avatar',
  'm.room.pinned_events',
  'm.room.tombstone',
]);

/** Membership changes that say nothing. */
const EMPTY_MEMBERSHIP = new Set(['none', 'error', 'notImplemented']);

/** Whether the timeline has a row for the event. */
export const isShown = (item: EventItem, options: RowOptions): boolean => {
  const { body } = item;
  switch (body.t) {
    case 'message':
    case 'sticker':
    case 'poll':
    case 'utd':
      return true;
    case 'redacted':
      return (
        options.showHidden ||
        (!!item.eventId && !!options.keptDeleted && options.keptDeleted(item.eventId))
      );
    case 'membership':
      if (EMPTY_MEMBERSHIP.has(body.change)) return options.showHidden;
      return !options.hideMembershipEvents;
    case 'profile':
      return !options.hideNickAvatarEvents;
    case 'state':
      return options.showHidden || SHOWN_STATE.has(body.eventType);
    default:
      return options.showHidden;
  }
};

/** Rows that look like messages: sender, avatar, body. Only these collapse. */
/**
 * What a message said when it was sent, to keep for after it is deleted: its
 * content, or for an edited message the original the backend found. An
 * edited message whose original is not known yet gives nothing, so that its
 * latest text is never kept in its place.
 */
export const sentContent = (item: EventItem): JsonValue | undefined => {
  if (item.body.t !== 'message') return undefined;
  if (item.previousContents.length > 0) return item.previousContents[0];
  return item.edited ? undefined : item.body.content;
};

export const isMessageRow = (item: EventItem): boolean => {
  const { t } = item.body;
  return t === 'message' || t === 'sticker' || t === 'poll' || t === 'utd' || t === 'redacted';
};

/** What two consecutive rows must share to be shown as one block. */
const blockKind = (item: EventItem): string =>
  item.body.t === 'message' ? item.body.eventType : item.body.t;

/**
 * Turns the items of a timeline into the rows to show: leaves out what the
 * settings hide, and decides where the date lines, the "New Messages" line
 * and the collapsed rows go.
 */
export const buildRows = (
  items: ReadonlyArray<TimelineItem>,
  options: RowOptions
): TimelineRow[] => {
  const rows: TimelineRow[] = [];
  let previous: EventItem | undefined;
  let markerPassed = false;

  items.forEach((entry) => {
    if (entry.kind === 'virtual') {
      // The read marker counts only when something was shown before it:
      // a marker at the very top separates nothing.
      if (entry.v.t === 'readMarker' && previous) markerPassed = true;
      return;
    }
    const item = entry;
    if (!isShown(item, options)) return;

    const dayDivider = previous !== undefined && !inSameDay(previous.ts, item.ts);
    // The user's own messages are not new to them.
    const newDivider = markerPassed && !item.isOwn;
    if (newDivider) markerPassed = false;

    const collapse =
      previous !== undefined &&
      !dayDivider &&
      !newDivider &&
      isMessageRow(item) &&
      isMessageRow(previous) &&
      previous.sender === item.sender &&
      blockKind(previous) === blockKind(item) &&
      minuteDifference(previous.ts, item.ts) < 2;

    rows.push({ item, collapse, dayDivider, newDivider });
    previous = item;
  });

  return rows;
};

/** The position of the read marker among the items, or -1. */
export const readMarkerIndex = (items: ReadonlyArray<TimelineItem>): number =>
  items.findIndex((entry) => entry.kind === 'virtual' && entry.v.t === 'readMarker');

/**
 * The row to open on for an event: its own, or, when it is not shown (such
 * as the event that created the room), the first row after it, else the last
 * one before it. Undefined when the event is not among the items.
 */
export const rowForEvent = (
  items: ReadonlyArray<TimelineItem>,
  rows: ReadonlyArray<TimelineRow>,
  eventId: string
): { row: TimelineRow; exact: boolean } | undefined => {
  const index = items.findIndex((entry) => entry.kind === 'event' && entry.eventId === eventId);
  if (index < 0) return undefined;
  const byId = new Map(rows.map((row) => [row.item.id, row]));
  const own = byId.get(items[index].id);
  if (own) return { row: own, exact: true };
  const after = items.slice(index + 1).find((entry) => byId.has(entry.id));
  const before = items
    .slice(0, index)
    .reverse()
    .find((entry) => byId.has(entry.id));
  const near = after ?? before;
  const row = near && byId.get(near.id);
  return row && { row, exact: false };
};

/** Whether the first item says that the room's history starts here. */
export const reachedStart = (items: ReadonlyArray<TimelineItem>): boolean => {
  const first = items[0];
  return first !== undefined && first.kind === 'virtual' && first.v.t === 'timelineStart';
};
