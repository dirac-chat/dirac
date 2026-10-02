import { EventItem, TimelineItem } from '../../../backend/protocol.gen';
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
      return options.showHidden;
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

/** Whether the first item says that the room's history starts here. */
export const reachedStart = (items: ReadonlyArray<TimelineItem>): boolean => {
  const first = items[0];
  return first !== undefined && first.kind === 'virtual' && first.v.t === 'timelineStart';
};
