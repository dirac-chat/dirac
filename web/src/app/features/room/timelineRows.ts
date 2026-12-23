import { EventItem, JsonValue, TimelineItem } from '../../../backend/protocol.gen';
import { plainBodyOf } from '../../utils/room';
import { TimeZone, inSameDay, minuteDifference } from '../../utils/time';
import { unsentState } from './message/sendStatus';

/** One event as the timeline shows it, with what goes above it. */
export type TimelineRow = {
  item: EventItem;
  /** The row continues the message above it: no avatar, name or time. */
  collapse: boolean;
  /** A date line goes above the row. */
  dayDivider: boolean;
  /** The "New Messages" line goes above the row. */
  newDivider: boolean;
  /** For the end of a poll: the poll, whose final results the row shows. */
  poll?: EventItem;
  /**
   * For the first of consecutive pictures shown as one group: the pictures
   * of the group, this one first. The others have no row of their own.
   */
  images?: EventItem[];
  /**
   * A removed event that the timeline leaves out lies between this row and
   * the one above: no group of pictures spans it.
   */
  afterRemoved?: true;
  /**
   * Messages are missing between this row and the one above (`gapBefore`
   * of this event, or of one the timeline leaves out just above it): a gap
   * row goes above it, and nothing continues or groups across it.
   */
  gapBefore?: true;
  /**
   * Replies may be missing between this row and whatever follows
   * (`gapAfter` of this event, or of one the timeline leaves out just below
   * it): a gap row goes below it, and nothing continues or groups across it.
   */
  gapAfter?: true;
};

/**
 * How the line's place names an item: by its event, which a timeline made
 * again (with hidden events shown, say) also holds; by the item while it has
 * no event ID yet.
 */
export const dividerKey = (item: TimelineItem): string =>
  (item.kind === 'event' && item.eventId) || item.id;

/** Whether `key` (from `dividerKey`) names this item. */
export const isKeyOf = (item: TimelineItem, key: string | undefined): boolean =>
  key !== undefined && (item.id === key || (item.kind === 'event' && item.eventId === key));

/**
 * Where a visit of a room puts its "New Messages" line, fixed for the visit
 * (as v1.9.3 kept it): the read marker moves as messages are read, the line
 * stays where it showed.
 */
export type DividerBoundary = {
  /**
   * The item the read marker stood before, by `dividerKey`. Left out while the marker is
   * further back than what is loaded: the line goes where the marker shows
   * once that is loaded.
   */
  beforeId?: string;
  /**
   * The newest item the line may go above, by `dividerKey`: the newest
   * when it was taken.
   */
  untilId?: string;
  /**
   * While `beforeId` is left out: the account's read marker (its event), the
   * line goes after once that is loaded.
   */
  readId?: string;
};

/** Whether two lines of a visit are the same: one object, or above one event. */
export const sameDivider = (
  a: DividerBoundary | null | undefined,
  b: DividerBoundary | null | undefined
): boolean => a === b || (!!a && !!b && a.beforeId !== undefined && a.beforeId === b.beforeId);

/** What a visit of a room keeps across the timelines it shows. */
export type RoomVisit = {
  /** The visit's line, once taken; `null` when it has none. */
  divider?: DividerBoundary | null;
  /** The room was read, up to its newest message, since the line was taken. */
  readSinceDivider?: boolean;
  /**
   * The line was taken on a count still provisional (offline, say): what
   * the room held then (its newest item, by `dividerKey`, and the read
   * marker's event), for the line it owes once the count is made.
   */
  provisionalOpening?: { untilId?: string; readId?: string };
  /** The "Jump to Unread" offer currently shown for this visit, if any. */
  offer?: string;
  /**
   * Takes the line (and any "Jump to Unread" offer) away: the user marked the
   * room as read. Only the line and offer there were when they did (`acted`,
   * taken then): a line placed since, for a message that came while the read
   * was on its way, stays.
   */
  dismiss?: (acted: { line: DividerBoundary | null | undefined; offer?: string }) => void;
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
  /**
   * Where the "New Messages" line goes: above the first shown event from
   * someone else from `beforeId` on, and no lower than `untilId`. `null`
   * for no line; left out, the line follows the timeline's read marker.
   */
  divider?: DividerBoundary | null;
  /** The zone whose days the date lines divide (left out: the system's). */
  timeZone?: TimeZone;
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
    // Shown with its poll, when it is the end that counts: see `buildRows`.
    case 'pollEnd':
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

type EventContent = Record<string, unknown>;
const contentOf = (value: JsonValue): EventContent =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : {};

/** The contents an edited message had before in which its text was another one, oldest first. */
const otherContents = (item: EventItem): EventContent[] => {
  if (item.body.t !== 'message' || item.body.eventType !== 'm.room.message') return [];
  const { body: current } = contentOf(item.body.content);
  if (typeof current !== 'string') return [];
  return item.previousContents
    .map(contentOf)
    .filter(({ body }) => typeof body === 'string' && body !== current);
};

/** Whether an edited message said something else before. */
export const hasEarlierTexts = (item: EventItem): boolean => otherContents(item).length > 0;

const earlierTextsOf = new WeakMap<EventItem, string[]>();
/**
 * What an edited message said before, oldest first: the texts that differ
 * from what it says now, each once.
 */
export const earlierTexts = (item: EventItem): string[] => {
  const known = earlierTextsOf.get(item);
  if (known) return known;
  const texts = [...new Set(otherContents(item).map((content) => plainBodyOf(content) ?? ''))];
  earlierTextsOf.set(item, texts);
  return texts;
};

export const isMessageRow = (item: EventItem): boolean => {
  const { t } = item.body;
  return (
    t === 'message' ||
    t === 'sticker' ||
    t === 'poll' ||
    t === 'pollEnd' ||
    t === 'utd' ||
    t === 'redacted'
  );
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
  // Past the newest item the line may go above.
  let dividerClosed = false;
  let removedPassed = false;
  let gapPassed = false;
  // Past a gap whose row goes below the row before it.
  let gapAbove = false;
  const { divider } = options;

  // The end of a poll shows the poll's final results, once: only the end
  // that counts, after the poll and while it is loaded. Other ends (a second
  // one, one by someone who may not end the poll) show nothing. Our own end
  // the homeserver has not acknowledged has no event ID yet: it is the one
  // of ours without one.
  const polls = new Map<string, EventItem>();
  const endShown = new Set<string>();
  const endIds = new Set(
    items.flatMap((entry) =>
      entry.kind === 'event' && entry.body.t === 'pollEnd' && entry.eventId ? [entry.eventId] : []
    )
  );
  const pollOfEnd = (item: EventItem): EventItem | undefined => {
    if (item.body.t !== 'pollEnd') return undefined;
    const poll = polls.get(item.body.pollEventId);
    if (!poll || poll.body.t !== 'poll' || poll.body.poll.endedBy !== item.sender) return undefined;
    const { endEventId } = poll.body.poll;
    const exact = endEventId !== undefined && item.eventId === endEventId;
    // Our own end while it is sent: the poll and the end's row learn its ID
    // at different moments, so until a row has the ID that counts, the card
    // stays on the end in flight.
    const inFlight =
      (item.eventId === undefined || item.txnId !== undefined) &&
      !(endEventId !== undefined && endIds.has(endEventId));
    if (!exact && !inFlight) return undefined;
    if (endShown.has(item.body.pollEventId)) return undefined;
    endShown.add(item.body.pollEventId);
    return poll;
  };

  const addRow = (item: EventItem) => {
    if (item.gapBefore) gapPassed = true;
    if (item.body.t === 'poll' && item.eventId) polls.set(item.eventId, item);
    if (!isShown(item, options)) {
      if (item.body.t === 'redacted') removedPassed = true;
      return;
    }
    const poll = pollOfEnd(item);
    // An end of ours that failed to send shows, card or not, with what can
    // be done about it; so does one still being sent while its poll shows
    // open: one whose votes are undisclosed closes only once the homeserver
    // has the end.
    const ended = item.body.t === 'pollEnd' ? polls.get(item.body.pollEventId) : undefined;
    const held =
      unsentState(item) !== undefined &&
      ended?.body.t === 'poll' &&
      ended.body.poll.endedBy === undefined;
    if (item.body.t === 'pollEnd' && !poll && item.sendState?.t !== 'failed' && !held) return;

    const dayDivider = previous !== undefined && !inSameDay(previous.ts, item.ts, options.timeZone);
    // The user's own messages are not new to them.
    const newDivider = markerPassed && !dividerClosed && !item.isOwn;
    if (newDivider) markerPassed = false;

    const collapse =
      previous !== undefined &&
      !gapPassed &&
      !gapAbove &&
      !dayDivider &&
      !newDivider &&
      isMessageRow(item) &&
      isMessageRow(previous) &&
      previous.sender === item.sender &&
      blockKind(previous) === blockKind(item) &&
      minuteDifference(previous.ts, item.ts) < 2;

    const row: TimelineRow = poll
      ? { item, collapse, dayDivider, newDivider, poll }
      : { item, collapse, dayDivider, newDivider };
    if (removedPassed) row.afterRemoved = true;
    removedPassed = false;
    if (gapPassed) row.gapBefore = true;
    gapPassed = false;
    gapAbove = false;
    rows.push(row);
    previous = item;
  };

  items.forEach((entry) => {
    if (entry.kind === 'virtual') {
      // The read marker counts only when something was shown before it:
      // a marker at the very top separates nothing.
      const followsMarker =
        divider === undefined ||
        (!!divider && divider.beforeId === undefined && divider.readId === undefined);
      if (followsMarker && entry.v.t === 'readMarker' && previous) markerPassed = true;
      return;
    }
    if (divider && isKeyOf(entry, divider.beforeId) && previous) markerPassed = true;
    addRow(entry);
    if (entry.gapAfter && rows.length > 0) {
      rows[rows.length - 1].gapAfter = true;
      gapAbove = true;
    }
    if (divider && isKeyOf(entry, divider.untilId)) {
      dividerClosed = true;
      markerPassed = false;
    }
  });

  return rows;
};

/** The position of the read marker among the items, or -1. */
export const readMarkerIndex = (items: ReadonlyArray<TimelineItem>): number =>
  items.findIndex((entry) => entry.kind === 'virtual' && entry.v.t === 'readMarker');

/**
 * The "New Messages" line where the read marker is: above the first event
 * after it, no lower than the newest event loaded now. `null` when the
 * marker is not followed by an event, or not preceded by one: a marker at
 * the top of what is loaded can still move once older events load.
 */
export const dividerAtMarker = (
  items: ReadonlyArray<TimelineItem>
): { beforeId: string; untilId: string } | null => {
  const marker = readMarkerIndex(items);
  if (marker < 0 || !items.slice(0, marker).some((entry) => entry.kind === 'event')) return null;
  const after = items.slice(marker + 1).filter((entry) => entry.kind === 'event');
  if (after.length === 0) return null;
  return { beforeId: dividerKey(after[0]), untilId: dividerKey(after[after.length - 1]) };
};

/**
 * The "New Messages" line after the account's read marker (the event it is
 * on): above the first event after it, no lower than the newest event loaded
 * now. `null` when nothing comes after it, undefined when it is not loaded.
 * The timeline's own marker item can be left where it was placed when older
 * events are filled in below it; the event it stands for cannot.
 */
export const dividerAfter = (
  items: ReadonlyArray<TimelineItem>,
  readId: string
): { beforeId: string; untilId: string } | null | undefined => {
  const index = items.findIndex((entry) => entry.kind === 'event' && entry.eventId === readId);
  if (index < 0) return undefined;
  const after = items.slice(index + 1).filter((entry) => entry.kind === 'event');
  if (after.length === 0) return null;
  return { beforeId: dividerKey(after[0]), untilId: dividerKey(after[after.length - 1]) };
};

/**
 * Where a visit of a room puts its "New Messages" line, from what the room
 * holds when it first shows. Undefined while nothing is loaded yet; `null`
 * for no line. A room that opens read has none, whatever its read marker
 * says: a marker can be left behind (a homeserver that keeps an older one, a
 * read by receipt only), and is never on its own a sign of unread messages.
 */
export const openingDivider = (
  items: ReadonlyArray<TimelineItem>,
  opensUnread: boolean,
  readId: string | undefined,
  markerPending = false
): DividerBoundary | null | undefined => {
  // A receipt can lie on either side of the fully-read marker. Wait for
  // placement before committing the visit to any boundary, even no line.
  if (markerPending) return undefined;
  const events = items.filter((entry) => entry.kind === 'event');
  if (events.length === 0) return undefined;
  if (!opensUnread) return null;
  const untilId = dividerKey(events[events.length - 1]);
  if (readId) {
    const after = dividerAfter(items, readId);
    if (after !== undefined) return after;
    // The read marker is further back than what is loaded: the line goes
    // after it once older messages are loaded, above nothing newer than what
    // there is now.
    return { untilId, readId };
  }
  // No read marker of the account's: the timeline's, from the receipt.
  const atMarker = dividerAtMarker(items);
  if (atMarker) return atMarker;
  return readMarkerIndex(items) >= 0 ? { untilId } : null;
};

/**
 * The line a visit that opened without one, on a count still provisional,
 * owes once the count is made and says unread: after the read marker, above
 * nothing newer than what the room held when it opened (messages that came
 * since, while the user looked, get none). `null` when it owes none.
 */
export const owedDivider = (
  items: ReadonlyArray<TimelineItem>,
  opensUnread: boolean,
  readId: string | undefined,
  openedUntil: string | undefined
): DividerBoundary | null => {
  if (!opensUnread || !openedUntil) return null;
  const index = (key: string) => items.findIndex((entry) => isKeyOf(entry, key));
  const until = index(openedUntil);
  if (until < 0) return null;
  let at: { beforeId: string } | null | undefined;
  if (readId) {
    at = dividerAfter(items, readId);
    // Not loaded: the line goes after it once it is.
    if (at === undefined) return { untilId: openedUntil, readId };
  } else at = dividerAtMarker(items);
  if (!at || index(at.beforeId) > until) return null;
  return { beforeId: at.beforeId, untilId: openedUntil };
};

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
  // A picture in a group is found in the group's row.
  const byId = new Map(
    rows.flatMap((row) => (row.images ?? [row.item]).map((item) => [item.id, row] as const))
  );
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

/** How a picture was shown the last time the rows were built. */
export type ImageRole = 'head' | 'member' | 'single';

export type ImageGroupOptions = {
  /** The row being edited, which stays a message of its own. */
  editId?: string;
  /** In a thread, replies to the thread may join a group. */
  inThread: boolean;
  /** How each picture was shown before, by item id. */
  previousRoles: ReadonlyMap<string, ImageRole>;
  /** Users the account ignores: their events are never part of a group. */
  ignoredUsers?: ReadonlySet<string>;
  /** The zone whose days a group stays within (left out: the system's). */
  timeZone?: TimeZone;
};

/** Pictures sent further apart than this do not form a group. */
const IMAGE_GROUP_MINUTES = 5;

/**
 * A picture that may be shown in a group: an image message alone, without a
 * caption, a reply, an edit or a thread. A picture still being sent joins
 * its group at once, showing how far it is; the item keeps its id once sent.
 */
const groupable = (item: EventItem, options: ImageGroupOptions): 'yes' | 'no' | 'notYet' => {
  const { body } = item;
  if (body.t !== 'message' || body.eventType !== 'm.room.message') return 'no';
  const content = body.content as { msgtype?: unknown; body?: unknown; filename?: unknown };
  if (content.msgtype !== 'm.image') return 'no';
  if (typeof content.filename === 'string' && content.filename !== content.body) return 'no';
  if (item.edited) return 'no';
  if (!options.inThread && (item.inReplyTo || item.threadSummary)) return 'no';
  if (item.id === options.editId) return 'notYet';
  return 'yes';
};

/**
 * Shows pictures that one sender sent one after another, a few minutes
 * apart at most, as one group: the first picture's row holds them all. A
 * removed event between two pictures, or one from an ignored user, ends
 * the group.
 *
 * A picture that was shown at the head of a group or on its own does not
 * become part of an older group that loads above it, so the view does not
 * jump; `roles` is what to pass as `previousRoles` the next time.
 */
export const groupImages = (
  rows: ReadonlyArray<TimelineRow>,
  options: ImageGroupOptions
): { rows: TimelineRow[]; roles: Map<string, ImageRole> } => {
  const grouped: TimelineRow[] = [];
  const roles = new Map<string, ImageRole>();
  let group: TimelineRow[] = [];

  const flush = () => {
    if (group.length === 1) {
      roles.set(group[0].item.id, 'single');
      grouped.push(group[0]);
    } else if (group.length > 1) {
      const [head, ...members] = group;
      roles.set(head.item.id, 'head');
      members.forEach((row) => roles.set(row.item.id, 'member'));
      const images = group.map((row) => row.item);
      const gapAfter = members[members.length - 1].gapAfter;
      grouped.push(gapAfter ? { ...head, images, gapAfter } : { ...head, images });
    }
    group = [];
  };

  rows.forEach((row) => {
    const { item } = row;
    if (row.afterRemoved || row.gapBefore) flush();
    const kind = options.ignoredUsers?.has(item.sender) ? 'no' : groupable(item, options);
    if (kind !== 'yes') {
      flush();
      grouped.push(row);
      return;
    }
    const last = group[group.length - 1]?.item;
    const previousRole = options.previousRoles.get(item.id);
    const joins =
      last !== undefined &&
      last.sender === item.sender &&
      !row.dayDivider &&
      !row.newDivider &&
      inSameDay(last.ts, item.ts, options.timeZone) &&
      minuteDifference(last.ts, item.ts) <= IMAGE_GROUP_MINUTES &&
      (previousRole === undefined || previousRole === 'member');
    if (!joins) flush();
    group.push(row);
    if (row.gapAfter) flush();
  });
  flush();

  return { rows: grouped, roles };
};
