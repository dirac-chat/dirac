import React, {
  MouseEventHandler,
  Ref,
  RefObject,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ReactEditor } from 'slate-react';
import { Editor } from 'slate';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { onPageCover } from '../../utils/pageCover';
import {
  EventPreviewList,
  ShownEventsContext,
  ImageThumbnailPreference,
} from '../../components/message';
import { useSetting, useTimeZone } from '../../state/preferences';
import { onceStaying } from '../../state/leftRoom';
import { onUpdateReload } from '../../state/updateCarry';
import { MessageViewerRenderer } from './message/MessageViewerRenderer';
import { mobileOrTablet } from '../../utils/user-agent';
import { overlayOpen } from '../../utils/dom';
import { replyDraftOf } from './message/replyDraft';
import { useEditNewestOnUp } from './editNewestOnUp';
import { makeStateEventParser } from './stateEventParser';
import { markAsReadFailure, roomSetKey } from '../../utils/markRoomsRead';
import { ReadFailuresContext } from './NoticeToasts';
import { diagnostics } from '../../utils/diagnostics';
import { onUserReturn, userAtWindow } from '../../utils/userAtWindow';
import { createMentionElement, moveCursor } from '../../components/editor';
import { isEditorLocked } from '../../components/editor/lock';
import {
  draftKey,
  type IEditDraft,
  roomIdToEditDraftsAtomFamily,
  roomIdToMsgDraftAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from '../../state/room/roomInputDrafts';
import {
  CHANGED_MEANWHILE,
  changesMessage,
  focusOpenEdit,
  messageBoxOpened,
  forgetEdit,
  messageOfEdit,
  renameEdit,
  wordsToMessageBox,
  writtenSinceOpened,
} from './message/keptEdit';
import { canEditMessage, editedTextOf } from './message/messageEdit';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
import { useOpenPersonCard } from '../../state/personCard';
import { useDocumentFocusChange } from '../../hooks/useDocumentFocusChange';
import { timelineJump } from './timelineJump';
import {
  coverProbes,
  rowEndInView,
  SeenRead,
  SeenReads,
  TimedRead,
  withRead,
} from './timelineRead';
import { getPowerLevelTag } from '../../hooks/usePowerLevelTags';
import { usePowerTags, useSenderLook } from '../../hooks/usePowerTags';
import {
  EventItem,
  Focus,
  RoomDetails,
  RoomSummary,
  TimelineItem,
  UserRef,
} from '../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSignIn,
  useStreamError,
  useStreamList,
  useStreamStatus,
} from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import { OwnPermissions, levelsOf, mayDeleteOthers } from '../../hooks/useRoomDetails';
import { EncUrlPreviewPrompt } from './EncUrlPreviewPrompt';
import { useLinkPreviews } from '../../state/hooks/encUrlPreview';
import {
  nameWithId,
  senderNameOf,
  senderNameShared,
  useMemberLookup,
} from '../../hooks/useMembers';
import { useRooms } from '../../hooks/useRooms';
import { useEdgeReached } from './useEdgeReached';
import { useMessageParsing } from './useMessageParsing';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import {
  DividerBoundary,
  ImageRole,
  RoomVisit,
  buildRows,
  dividerKey,
  sameDivider,
  groupImages,
  isShown,
  reachedStart,
  readMarkerIndex,
} from './timelineRows';
import { OwnReads, onlyOwnSince } from './ownReads';
import { usePushNotice } from '../../hooks/useNotice';
import { NoticeStatus } from '../../state/notices';
import { failureText } from '../../utils/failureText';
import { wasCancelled } from '../../utils/quietRetry';
import { getCachedMessage } from '../../plugins/message-cache';
import { useTimelineImageViewer } from './timelineImageViewer';
import { OlderFailed } from './timeline/TimelineDividers';
import { UnreadFloat, LatestFloat } from './timeline/TimelineFloats';
import { TimelineFrame, TimelineIntro } from './timeline/TimelineFrame';
import { OlderPlaceholders, NewerPlaceholder } from './timeline/TimelinePlaceholders';
import { TimelineRows } from './timeline/TimelineRows';
import { TimelineLiveHandoff } from './timeline/handoff';
import { TimelineRowContext } from './timeline/rowContext';
import { wordsIn, BOTTOM_SLACK } from './timeline/shared';
import { useNewMessagesLine } from './timeline/useNewMessagesLine';
import { useRowWindow } from './timeline/useRowWindow';
import { useTimelineOpening } from './timeline/useTimelineOpening';
import { useTimelinePages } from './timeline/useTimelinePages';
import { useTimelineScroll } from './timeline/useTimelineScroll';
import { useViewPlace } from './timeline/useViewPlace';

const messageBoxHasFocus = (): boolean =>
  document.activeElement?.getAttribute('data-editable-name') === 'RoomInput';

/** Whether the error says that a message is not there, or not for the user. */
const isGone = (error: BackendError): boolean =>
  ['not_found', 'bad_request'].includes(error.code) ||
  ['M_NOT_FOUND', 'M_FORBIDDEN'].includes(error.errcode ?? '');
/** What the user reads when the message a link or a quote leads to cannot be shown. */
const unreachableText = (error: BackendError): string =>
  isGone(error)
    ? 'The message could not be found.'
    : failureText('The message could not be shown', error);

// Let opening history settle before allowing the automatic read receipt.
const UNREAD_LOOK_DELAY = 800;
/** How long a room is on screen before it is read. */
const OPENING_READ_MS = 600;
/** How long a thread's seek, at the thread's start, waits for the thread's
 * root before it shows the event in the room anyway. */
const SEEK_SETTLE_MS = 3000;
/** How soon a covered timeline is looked at again, at first and at most. */
const COVERED_LOOK_MS = 600;
const COVERED_LOOK_MAX_MS = 5000;
// The place reading stopped that the user was already offered, by sign-in
// and room: it
// is not offered again when the room's timeline is built anew.
const dismissedUnread = new Map<string, string>();

export type RoomTimelineHandle = {
  restoreAfterResize: () => void;
  /**
   * The user sent a message to what this timeline shows: the view goes to
   * the newest messages, as Jump to Latest takes it there.
   */
  showSent: () => void;
  /** Opens the edit that was left open and waits, wherever its message is. */
  continueEdit: () => void;
};

type RoomTimelineProps = {
  ref?: Ref<RoomTimelineHandle>;
  room: RoomSummary;
  details: RoomDetails;
  permissions: OwnPermissions;
  direct: boolean;
  /**
   * Which timeline of the room: the live one, or the events around one
   * event that the live one has not loaded.
   */
  focus: Focus;
  showHidden: boolean;
  /** The visit of the room this timeline is part of. */
  visit: RoomVisit;
  /** The event the address of the page names. */
  eventId?: string;
  /**
   * Asks for the timeline around an event that is not among the loaded
   * ones, or, without an event, for the live timeline again.
   */
  onJump: (eventId?: string, follow?: TimelineLiveHandoff) => void;
  /** Told as soon as the event that the address names is here, before it is painted. */
  onLinkedRead?: (item: EventItem) => void;
  liveHandoff?: TimelineLiveHandoff;
  /** Opens the thread that starts at an event. */
  onOpenThread: (eventId: string) => void;
  roomInputRef: RefObject<HTMLElement | null>;
  editor: Editor;
  /** The `id` of the item being edited. */
  editId?: string;
  onEdit: (item?: EventItem, byItself?: boolean) => void;
  /** The message being edited, as it is now. */
  onEditedItem: (item: EventItem) => void;
  /** An edit left open waits to be gone on with in the view of this draft key, or none does. */
  onEditWaits: (draftId: string | undefined) => void;
  onHold: (scroll: HTMLElement) => void;
  onReady: () => void;
  onPainted: () => void;
  onClosed: () => void;
};

export function RoomTimeline({
  ref,
  room,
  details,
  permissions,
  direct,
  focus,
  showHidden,
  visit,
  eventId,
  onJump,
  onLinkedRead,
  liveHandoff,
  onOpenThread,
  roomInputRef,
  editor,
  editId,
  onEdit,
  onEditedItem,
  onEditWaits,
  onHold,
  onReady,
  onPainted,
  onClosed,
}: RoomTimelineProps) {
  const { roomId } = room;
  const openPersonCard = useOpenPersonCard();
  const account = useAccount();
  const command = useCommand();
  const rooms = useRooms();
  const memberOf = useMemberLookup(roomId);
  const pushNotice = usePushNotice();

  const hideActivity = !useSetting('activity')[0];
  const [isMarkdown] = useSetting('markdown');
  const [messageLayout] = useSetting('messageLayout');
  const [messageSpacing] = useSetting('messageSpacing');
  const hideMembershipEvents = !useSetting('showMembership')[0];
  const hideNickAvatarEvents = !useSetting('showProfileChanges')[0];
  const mediaAutoLoad = useRoomMediaAutoLoad(roomId);
  const showUrlPreview = useLinkPreviews(room);
  const [showRedactedContent] = useSetting('showDeleted');
  const [showDeveloperTools] = useSetting('developerTools');
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const timeZone = useTimeZone();

  // A reply picked here goes to the draft of this timeline: the room's main
  // timeline, or this thread, of the sign-in shown.
  const signIn = useSignIn();
  const viewDraftKey = draftKey(
    account,
    roomId,
    focus.t === 'thread' ? focus.rootId : undefined,
    signIn
  );
  // The same room of two accounts has an offer of its own in each.
  const dismissKey = `${account}\n${signIn ?? ''}\n${roomId}`;
  const setReplyDraft = useSetAtom(roomIdToReplyDraftAtomFamily(viewDraftKey));

  const canRedact = mayDeleteOthers(permissions);
  const canDeleteOwn = permissions.event('m.room.redaction');
  const canSendReaction = permissions.event('m.reaction');
  const canMessage = permissions.event('m.room.message');
  const canPinEvent = permissions.stateEvent('m.room.pinned_events');
  // Names in the color of their power tag; in a direct chat, and with the
  // legacy setting, in a color of each user's own.
  const senderLook = useSenderLook(roomId, details, direct);
  const powerTags = usePowerTags(roomId, levelsOf(details));

  // ---- what the room holds

  // The live timeline and a thread end at their newest message. Around an
  // event the newest messages are not on screen: the view does not follow
  // the room, and nothing in it counts as read.
  const live = focus.t !== 'event';
  const inThread = focus.t === 'thread';
  const focusedEventId = focus.t === 'event' ? focus.eventId : undefined;
  const params = useMemo(() => ({ roomId, focus, showHidden }), [roomId, focus, showHidden]);
  const items = useStreamList('timeline', params, account);
  const status = useStreamStatus('timeline', params, account);
  // A timeline around an event says it reached the start only by what
  // loading older events answers: it has no item for the start.
  const olderSide = useEdgeReached(params, items, 1);
  const { ask: askOldest, isAnswered: isOldestKnown } = olderSide;
  const atRoomStart = reachedStart(items);
  const atStart = atRoomStart || olderSide.answered;
  // The same once the last older messages are here too. A room has the item
  // then, and a thread its root, which comes with its oldest replies.
  const rootId = focus.t === 'thread' ? focus.rootId : undefined;
  const startShown =
    atRoomStart ||
    olderSide.joined ||
    (olderSide.answered &&
      !!rootId &&
      items.some((item) => item.kind === 'event' && item.eventId === rootId));

  const [pictureRows] = useSetting('pictureRows');
  const compactImages = pictureRows !== 'separate';
  const wrapImageGroups = pictureRows === 'wrapped';
  const ignoredUserList = useIgnoredUsers();
  const ignoredUsers = useMemo(() => new Set(ignoredUserList), [ignoredUserList]);
  // How each picture was shown when the rows were last built: one shown on
  // its own does not join a group that loads above it.
  const imageRolesRef = useRef<ReadonlyMap<string, ImageRole>>(new Map());
  const unreadLine = useNewMessagesLine({ account, room, details, focus, visit, items, status });
  const {
    mainTimeline,
    visitDivider,
    setVisitDivider,
    rowDivider,
    markerPending,
    markerPendingRef,
    syncCounting,
    counted,
  } = unreadLine;
  const grouped = useMemo(() => {
    const built = buildRows(items, {
      showHidden,
      hideMembershipEvents,
      hideNickAvatarEvents,
      keptDeleted: (deletedId) => getCachedMessage(account, deletedId) !== undefined,
      divider: rowDivider,
      timeZone,
    });
    if (!compactImages) return { rows: built, roles: new Map<string, ImageRole>() };
    return groupImages(built, {
      editId,
      inThread,
      previousRoles: imageRolesRef.current,
      ignoredUsers,
      timeZone,
    });
  }, [
    items,
    showHidden,
    hideMembershipEvents,
    hideNickAvatarEvents,
    compactImages,
    editId,
    inThread,
    ignoredUsers,
    account,
    rowDivider,
    timeZone,
  ]);
  useEffect(() => {
    imageRolesRef.current = grouped.roles;
  }, [grouped]);
  const allRows = grouped.rows;

  // What messages no longer say is hidden, or with "Show Redacted Content"
  // shown, except on the messages the user turned it around for.
  const [hiddenContentToggled, setHiddenContentToggled] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  useEffect(() => {
    setHiddenContentToggled(new Set());
  }, [showRedactedContent]);
  const handleHiddenContentToggle = useCallback((toggledId: string) => {
    setHiddenContentToggled((current) => {
      const next = new Set(current);
      if (next.has(toggledId)) next.delete(toggledId);
      else next.add(toggledId);
      return next;
    });
  }, []);
  const isHiddenContentVisible = (toggledId: string | undefined) =>
    !!toggledId && showRedactedContent !== hiddenContentToggled.has(toggledId);

  const win = useRowWindow({ params, allRows, live, editId });
  const { following, followingRef, allRowsRef, rangeRef, rows, showRowsAround } = win;
  const itemsRef = useRef<ReadonlyArray<TimelineItem>>(items);
  itemsRef.current = items;

  // One image viewer for the timeline, stepping through all its pictures.
  const imageViewer = useTimelineImageViewer(items, room.roomId);
  const [timelineImageThumbnails] = useSetting('pictureThumbnails');
  const thumbnailPreference = useMemo<ImageThumbnailPreference | undefined>(() => {
    if (!timelineImageThumbnails) return undefined;
    const dpr = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    return {
      width: Math.round(300 * dpr),
      height: Math.round(400 * dpr),
      resizeMethod: 'scale',
    };
  }, [timelineImageThumbnails]);
  // The events loaded here, for the previews of the messages a pin names.
  const shownEvents = useMemo(() => {
    const events = new Map<string, EventItem>();
    items.forEach((item) => {
      if (item.kind === 'event' && item.eventId) events.set(item.eventId, item);
    });
    return events;
  }, [items]);

  // ---- names and links inside messages

  const nameOf = useCallback(
    (userId: string, profile?: UserRef) => senderNameOf(memberOf(userId), profile, userId),
    [memberOf]
  );
  const nameShared = useCallback(
    (userId: string, profile: boolean) => senderNameShared(memberOf(userId), profile),
    [memberOf]
  );
  const sayName = useCallback(
    (userId: string, profile?: UserRef) =>
      nameWithId(nameOf(userId, profile), userId, nameShared(userId, false)),
    [nameOf, nameShared]
  );
  const { linkifyOpts, htmlReactParserOptions } = useMessageParsing(roomId, memberOf);

  const viewPlace = useViewPlace({
    params,
    items,
    allRows,
    live,
    inThread,
    focusedEventId,
    eventId,
    win,
  });
  const {
    scrollRef,
    contentRef,
    place,
    anchorRef,
    positioned,
    placedLinkRef,
    highlightId,
    setReveal,
    manualSeek,
    setManualSeek,
    routeJump,
    linkedRow,
    markReadCheckRef,
    setFollowingState,
    recordAnchor,
    scrollInputAtRef,
  } = viewPlace;
  const pages = useTimelinePages({
    command,
    room,
    params,
    items,
    allRows,
    live,
    atStart,
    startShown,
    askOldest,
    isOldestKnown,
    syncCounting,
    win,
    viewPlace,
  });
  const {
    loadingBack,
    loadRetry,
    isOlderAwaited,
    loadOlder,
    retryOlder,
    gapLoading,
    gapFailed,
    gapObserverRef,
    retryGap,
  } = pages;
  const scrolling = useTimelineScroll({
    allRows,
    live,
    focusedEventId,
    editId,
    onJump,
    itemsRef,
    win,
    viewPlace,
    pages,
  });
  const { handleScroll } = scrolling;
  const {
    lineOwedRef,
    painted,
    paintedRef,
    observeBackAnchor,
    observeFrontAnchor,
    showPlaceholders,
    showNewerPlaceholder,
    showOlderFailed,
    restoreAfterResize,
    handleJumpToLatest,
  } = useTimelineOpening({
    account,
    roomId,
    params,
    items,
    allRows,
    status,
    live,
    eventId,
    visit,
    liveHandoff,
    roomInputRef,
    onJump,
    onHold,
    onReady,
    onPainted,
    onClosed,
    itemsRef,
    unreadLine,
    win,
    viewPlace,
    pages,
    scrolling,
  });

  // ---- reading

  const latestEventId = useMemo(() => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const entry = items[index];
      if (entry.kind === 'event' && entry.eventId) return entry.eventId;
    }
    return undefined;
  }, [items]);
  // v1.9.3's `roomHaveUnread`: the room shows as unread, or, muted, still
  // holds unread messages (a muted room is read as any other).
  const hasUnread = room.unread.dot || room.unread.messages > 0 || room.unread.markedUnread;
  const markedRef = useRef<string>(undefined);
  const hasUnreadRef = useRef(hasUnread);
  hasUnreadRef.current = hasUnread;
  const { provisional } = room.unread;
  // Until the room's count was known once, what it opens with is not decided,
  // and the room is not read (`counted`).
  const countedRef = useRef(counted);
  countedRef.current = counted;

  // Where reading stopped, when the room opens with unread messages and that
  // place is more than a screen above what is shown: the user is offered to
  // go there, and the room is not marked as read behind their back.
  const [unreadTarget, setUnreadTarget] = useState<string>();
  const unreadTargetRef = useRef<string>(undefined);
  unreadTargetRef.current = unreadTarget;
  // Whether it has been decided to make the offer or not. Until then the
  // room is not marked as read either.
  const [unreadLooked, setUnreadLooked] = useState(false);
  const unreadLookedRef = useRef(false);
  // The opening's line, placed once the history it goes in came: the room
  // opens on it as if it had been there, unless the user has scrolled since
  // or the room already settled what it offers. When placement itself
  // was pending, open at the settled line even if it is far above the
  // receipt. For older history loaded later, keep the usual distance limit.
  useLayoutEffect(() => {
    const owed = lineOwedRef.current;
    const scroll = scrollRef.current;
    if (!owed || !scroll || !visitDivider?.beforeId) return;
    if (scrollInputAtRef.current > owed.at || unreadLookedRef.current) {
      lineOwedRef.current = undefined;
      return;
    }
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (!line) return;
    lineOwedRef.current = undefined;
    const view = scroll.getBoundingClientRect();
    const box = line.getBoundingClientRect();
    const top = box.top - view.top;
    if (top < 0 && (owed.waitingForMarker || box.bottom > view.top - view.height)) {
      scroll.scrollTop += top - 8;
      setFollowingState(false);
      recordAnchor();
    }
  }, [
    visitDivider,
    rows,
    setFollowingState,
    recordAnchor,
    lineOwedRef,
    scrollRef,
    scrollInputAtRef,
    contentRef,
  ]);

  const { fullyReadEventId } = details;
  const fullyReadEventIdRef = useRef(fullyReadEventId);
  fullyReadEventIdRef.current = fullyReadEventId;
  // `lookAtNewest`, set below.
  const newestSeenRef = useRef<() => boolean>(() => false);
  /** Whether the row of an event is on screen, or less than a screen above. */
  const rowNear = useCallback(
    (targetId: string): boolean => {
      const scroll = scrollRef.current;
      const item = itemsRef.current.find(
        (entry) => entry.kind === 'event' && entry.eventId === targetId
      );
      if (!scroll || !item) return false;
      const element = contentRef.current?.querySelector<HTMLElement>(
        `[data-item-id="${CSS.escape(item.id)}"]`
      );
      if (!element) return false;
      const view = scroll.getBoundingClientRect();
      return element.getBoundingClientRect().bottom > view.top - view.height;
    },
    [contentRef, scrollRef]
  );
  useEffect(() => {
    if (
      !painted ||
      focus.t !== 'live' ||
      status !== 'ready' ||
      !counted ||
      markerPending ||
      unreadLookedRef.current
    )
      return undefined;
    // The first snapshot can leave the marker just outside the loaded page.
    // Wait for the opening history changes to settle before looking for it.
    const timer = window.setTimeout(() => {
      unreadLookedRef.current = true;
      setUnreadLooked(true);
      if (!hasUnreadRef.current || !fullyReadEventId) return;
      if (dismissedUnread.get(dismissKey) === fullyReadEventId) return;
      // A room that shows its newest message, in a focused window, is read
      // (as in v1.9.3): there is nothing to offer then.
      if (newestSeenRef.current()) return;
      if (!rowNear(fullyReadEventId)) setUnreadTarget(fullyReadEventId);
    }, UNREAD_LOOK_DELAY);
    return () => window.clearTimeout(timer);
  }, [
    painted,
    focus,
    status,
    items.length,
    loadingBack,
    markerPending,
    fullyReadEventId,
    dismissKey,
    rowNear,
    counted,
  ]);
  const dismissUnreadTarget = useCallback(() => {
    if (!paintedRef.current) return;
    if (unreadTargetRef.current) dismissedUnread.set(dismissKey, unreadTargetRef.current);
    setUnreadTarget(undefined);
  }, [dismissKey, paintedRef]);
  // Scrolling up to the place by hand ends the offer as well.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !unreadTarget) return undefined;
    const onScroll = () => {
      if (rowNear(unreadTarget)) dismissUnreadTarget();
    };
    scroll.addEventListener('scroll', onScroll, { passive: true });
    return () => scroll.removeEventListener('scroll', onScroll);
  }, [unreadTarget, rowNear, dismissUnreadTarget, scrollRef]);

  // The read marker is above an event of the timeline.
  const markerBehindRef = useRef(false);
  markerBehindRef.current = useMemo(() => {
    const marker = readMarkerIndex(items);
    return marker >= 0 && items.slice(marker + 1).some((entry) => entry.kind === 'event');
  }, [items]);

  const latestEventIdRef = useRef(latestEventId);
  latestEventIdRef.current = latestEventId;

  // Messages from others that come while the user is not looking (the window
  // is in the background, or the view is away from the newest message) get
  // the line above the first of them, as in v1.9.3: when the visit has none,
  // or, in the background, when the room was read since it was taken.
  // Messages that come while the user looks at the room get no line.
  const newestItemRef = useRef<string>(undefined);
  useEffect(() => {
    if (!mainTimeline || visitDivider === undefined) return;
    let newest: TimelineItem | undefined;
    for (let index = items.length - 1; !newest && index >= 0; index -= 1) {
      if (items[index].kind === 'event') newest = items[index];
    }
    const before = newestItemRef.current;
    newestItemRef.current = newest?.id;
    if (!newest || before === undefined || before === newest.id) return;
    const inUse = document.visibilityState === 'visible' && document.hasFocus();
    if (inUse && followingRef.current) return;
    if (visitDivider !== null && (inUse || !visit.readSinceDivider)) return;
    const from = items.findIndex((entry) => entry.kind === 'event' && entry.id === before);
    // The newest item before is gone: the timeline was replaced, not added to.
    if (from < 0) return;
    const options = { showHidden, hideMembershipEvents, hideNickAvatarEvents };
    const first = items
      .slice(from + 1)
      .find(
        (entry) =>
          entry.kind === 'event' &&
          !entry.isOwn &&
          entry.body.t !== 'pollEnd' &&
          isShown(entry, options)
      );
    if (!first) return;
    const next = { beforeId: dividerKey(first) };
    // eslint-disable-next-line no-param-reassign
    visit.divider = next;
    // eslint-disable-next-line no-param-reassign
    visit.readSinceDivider = false;
    setVisitDivider(next);
  }, [
    mainTimeline,
    visitDivider,
    visit,
    items,
    showHidden,
    hideMembershipEvents,
    hideNickAvatarEvents,
    followingRef,
    setVisitDivider,
  ]);
  /**
   * Whether the user sees the room's newest message now: the live timeline
   * is at its bottom, its newest row that shows anything is in view to its
   * end, nothing is over that row (a dialog, the image viewer, a sheet, the
   * phone's room list, the previous room's frame, a loading state), and the
   * window has focus and somebody at it. `covered` means only something over it is missing.
   */
  // What the last look missed, for the diagnostics.
  const unseenWhyRef = useRef('');
  const lookAtNewest = useCallback((): 'seen' | 'covered' | 'unseen' => {
    const unseen = (why: string) => {
      unseenWhyRef.current = why;
      return 'unseen' as const;
    };
    const scroll = scrollRef.current;
    const content = contentRef.current;
    const all = allRowsRef.current;
    if (!scroll || !content || all.length === 0) return unseen('empty');
    if (rangeRef.current.end !== all.length) return unseen('scrolled');
    if (place.aboveEnd() >= BOTTOM_SLACK) {
      return unseen('scrolled');
    }
    // The newest row that shows anything: a row can render nothing (a call
    // membership refresh with hidden events shown, a change of pins that
    // changes nothing), and is then seen with the row before it.
    let element: HTMLElement | null = null;
    for (let index = all.length - 1; !element && index >= rangeRef.current.start; index -= 1) {
      const id = CSS.escape(all[index].item.id);
      element = content.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
      // Not rendered yet: what it shows is still to come.
      if (!element && !content.querySelector(`[data-empty-row="${id}"]`)) {
        return unseen('not-rendered');
      }
    }
    if (!element) return unseen('not-rendered');
    const view = scroll.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!rowEndInView(box, view.top, view.bottom)) return unseen('out-of-view');
    if (scroll.hasAttribute('data-timeline-loading')) return 'covered';
    const shown = coverProbes(box, view).some(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return !!hit && (scroll.contains(hit) || !!hit.closest('[data-timeline-float]'));
    });
    if (!shown) return 'covered';
    if (!document.hasFocus() || document.visibilityState !== 'visible') return unseen('no-focus');
    // A window left in focus with nobody at it reads nothing: the user's
    // other devices go on telling of what comes.
    if (!userAtWindow()) return unseen('away');
    return 'seen';
  }, [place, allRowsRef, contentRef, rangeRef, scrollRef]);
  newestSeenRef.current = () => lookAtNewest() === 'seen';

  // Whether this view of the room is still up.
  const viewUpRef = useRef(true);

  // For the diagnostics: what the newest row is, and the room's count.
  const unreadRef = useRef(room.unread);
  unreadRef.current = room.unread;
  const newestKind = useCallback(() => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && entry.eventId) return entry.body.t;
    }
    return undefined;
  }, []);
  // An unread room whose newest message is not read is noted once for each
  // message and reason.
  const heldNoteRef = useRef<string>(undefined);
  const noteHeld = useCallback(
    (why: string) => {
      const newest = latestEventIdRef.current;
      if (!hasUnreadRef.current || markedRef.current === newest) return;
      const note = `${newest} ${why}`;
      if (heldNoteRef.current === note) return;
      heldNoteRef.current = note;
      diagnostics.readHeld(params.roomId, why, newestKind());
    },
    [params, newestKind]
  );

  // Reads up to a message that was seen. It counts as read, and the offer
  // goes, only once the read went through.
  const sendReadRef = useRef<(read: TimedRead) => Promise<unknown> | undefined>(undefined);
  sendReadRef.current = (read) => {
    // A retry or queued read can outlive the snapshot that scheduled it.
    if (markerPendingRef.current) return undefined;
    const answer = command(
      'timeline.markRead',
      withRead({ ...params, private: hideActivity }, read)
    );
    diagnostics.read('seen', params.roomId, newestKind(), () => unreadRef.current, answer);
    return answer;
  };
  const readDoneRef = useRef<(read: SeenRead, last: boolean) => void>(undefined);
  readDoneRef.current = (read, last) => {
    markedRef.current = read.eventId;
    // eslint-disable-next-line no-param-reassign
    if (!inThread && read.eventId === latestEventIdRef.current) visit.readSinceDivider = true;
    if (read.offered && unreadTargetRef.current) setUnreadTarget(undefined);
    // A newer message came while this read was on its way.
    if (last && viewUpRef.current && latestEventIdRef.current !== read.eventId) {
      markReadCheckRef.current();
    }
  };
  const [seenReads] = useState(
    () =>
      new SeenReads(
        (read) => sendReadRef.current?.(read),
        (read, last) => readDoneRef.current?.(read, last)
      )
  );
  useLayoutEffect(() => {
    viewUpRef.current = true;
    seenReads.setOpen(true);
    return () => {
      viewUpRef.current = false;
      seenReads.setOpen(false);
    };
  }, [seenReads]);
  const ownReadsRef = useRef<OwnReads>(undefined);
  ownReadsRef.current ??= new OwnReads((own, at) =>
    seenReads.see({ eventId: own, offered: false }, at)
  );
  // Leaving the room, or the app, the user's own messages are read too.
  useEffect(() => {
    const ownReads = ownReadsRef.current;
    const onLeave = () => ownReads?.flush();
    const onHidden = () => {
      if (document.visibilityState === 'hidden') onLeave();
    };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', onLeave);
      onLeave();
    };
  }, []);

  // The room is read, without the user asking, only when its newest message
  // is seen (`lookAtNewest`), and still is a frame later: it was painted.
  const markSeen = useCallback(() => {
    if (!latestEventId) return;
    // Its newest message seen, the room is read, also with Jump to Unread
    // offered (it opened at the bottom before its read marker was known, or
    // the marker is further back than what is loaded): the offer goes with
    // the read, as in v1.9.3.
    const offered = !inThread && !!unreadTargetRef.current;
    if (inThread) {
      // A thread is read as soon as it shows, and again with every reply
      // that comes while it is followed: its own receipt, whatever the
      // room's count says. The backend picks the reply the receipt is for:
      // the newest up to the one seen that is not the root or removed.
      if (markedRef.current === latestEventId) return;
    } else {
      if (markerPendingRef.current) {
        noteHeld('opening');
        return;
      }
      if (!countedRef.current) {
        noteHeld('count');
        return;
      }
      if (focus.t === 'live' && hasUnreadRef.current && !unreadLookedRef.current) {
        noteHeld('opening');
        return;
      }
      // The room's count can say read while its read marker, which places
      // the "New Messages" line and where the room opens, is still behind:
      // another client sent only a receipt, or the user's own message came
      // last. Seen to the end, the marker comes along.
      // From what the page knows, not only from a marker row: the room's
      // read marker is not on its newest event (or there is none), also when
      // the marker's event is further back than what is loaded, or one the
      // timeline does not show.
      const behind = markerBehindRef.current || fullyReadEventIdRef.current !== latestEventId;
      // Once in each visit the room is read even when nothing says it is
      // behind (as v1.9.3 read it at the bottom): its read marker can be on
      // an event this device does not hold, which the page cannot compare.
      // The backend writes nothing when neither the receipt nor the marker
      // would move.
      if (markedRef.current === latestEventId && !hasUnreadRef.current && !behind) return;
    }
    if (
      !inThread &&
      !offered &&
      !hasUnreadRef.current &&
      document.hasFocus() &&
      onlyOwnSince(
        itemsRef.current,
        (id) => id === markedRef.current || id === fullyReadEventIdRef.current
      )
    ) {
      ownReadsRef.current?.wait(latestEventId);
      return;
    }
    // The event seen is named: the backend reads up to it, not up to
    // whatever came in since.
    ownReadsRef.current?.covered();
    seenReads.see({ eventId: latestEventId, offered });
  }, [inThread, focus, latestEventId, noteHeld, seenReads, markerPendingRef]);

  // While something stays over the timeline, it is looked at again less and
  // less often (up to every few seconds), and at once when a dialog, menu or
  // viewer above it closes.
  const lookFrameRef = useRef<number>(undefined);
  const coveredRef = useRef<{ timer?: number; delay: number }>({ delay: COVERED_LOOK_MS });
  const tryMarkAsRead = useCallback(() => {
    if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
    lookFrameRef.current = undefined;
    const covered = coveredRef.current;
    window.clearTimeout(covered.timer);
    covered.timer = undefined;
    if (!paintedRef.current || !live || !latestEventId) return;
    const lookAgainIfCovered = (look: 'seen' | 'covered' | 'unseen') => {
      if (look !== 'seen') noteHeld(look === 'covered' ? look : unseenWhyRef.current);
      if (look !== 'covered') {
        covered.delay = COVERED_LOOK_MS;
        return;
      }
      const waiting = inThread
        ? markedRef.current !== latestEventIdRef.current
        : hasUnreadRef.current || markerBehindRef.current;
      if (!waiting) return;
      covered.timer = window.setTimeout(() => markReadCheckRef.current(), covered.delay);
      covered.delay = Math.min(covered.delay * 2, COVERED_LOOK_MAX_MS);
    };
    const newest = latestEventId;
    lookFrameRef.current = requestAnimationFrame(() => {
      const first = lookAtNewest();
      if (first !== 'seen') {
        lookFrameRef.current = undefined;
        lookAgainIfCovered(first);
        return;
      }
      lookFrameRef.current = requestAnimationFrame(() => {
        lookFrameRef.current = undefined;
        if (!paintedRef.current) return;
        const second = lookAtNewest();
        lookAgainIfCovered(second);
        if (second !== 'seen') return;
        // A newer row came between the looks: look at that one.
        if (latestEventIdRef.current !== newest) markReadCheckRef.current();
        else markSeen();
      });
    });
  }, [
    live,
    inThread,
    latestEventId,
    lookAtNewest,
    markSeen,
    noteHeld,
    paintedRef,
    markReadCheckRef,
  ]);
  useLayoutEffect(() => {
    const covered = coveredRef.current;
    const portal = document.getElementById('portalContainer');
    const observer = new MutationObserver(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    if (portal) observer.observe(portal, { childList: true });
    const stopCover = onPageCover(() => {
      if (covered.timer !== undefined) markReadCheckRef.current();
    });
    return () => {
      observer.disconnect();
      stopCover();
      if (lookFrameRef.current !== undefined) cancelAnimationFrame(lookFrameRef.current);
      lookFrameRef.current = undefined;
      window.clearTimeout(covered.timer);
    };
  }, [markReadCheckRef]);
  markReadCheckRef.current = tryMarkAsRead;
  useEffect(() => onUserReturn(() => markReadCheckRef.current()), [markReadCheckRef]);

  // When the room came on screen.
  const openedAtRef = useRef<number>(undefined);
  useEffect(() => {
    if (!painted || status !== 'ready') return undefined;
    // Give the view a moment: opening a room and leaving at once reads
    // nothing. From then on what comes in view is read at once, so that the
    // user's other devices do not tell of it. A thread is read at once.
    openedAtRef.current ??= performance.now();
    const left = inThread ? 0 : openedAtRef.current + OPENING_READ_MS - performance.now();
    const timer = window.setTimeout(tryMarkAsRead, Math.max(0, left));
    // Looked at again once the view has settled, if that came too early.
    const again = window.setTimeout(() => {
      if (markedRef.current !== latestEventIdRef.current) tryMarkAsRead();
    }, Math.max(0, left) + OPENING_READ_MS);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(again);
    };
  }, [
    painted,
    status,
    inThread,
    tryMarkAsRead,
    following,
    // What is mounted changed: the newest row may have come into view.
    rows,
    hasUnread,
    counted,
    unreadTarget,
    unreadLooked,
    // Placement can settle on the same ID as the provisional receipt.
    markerPending,
    fullyReadEventId,
  ]);

  // The offer goes once the room is read: refused, the room stays unread and
  // the offer stays, to be pressed again.
  // The line goes once the room is read, as in v1.9.3, but never from under
  // the user's eyes: once it has been on screen in a window in use and the
  // user has gone past it (it is above the view), or at once when they mark
  // the room as read (Mark as Read, Escape).
  const dismissDivider = useCallback(
    (acted?: { line: DividerBoundary | null | undefined; offer?: string }) => {
      // The Jump to Unread offer there was when the user asked goes too.
      if (acted?.offer && unreadTargetRef.current === acted.offer) dismissUnreadTarget();
      if (!mainTimeline || visit.divider === null) return;
      if (acted && !sameDivider(visit.divider, acted.line)) return;
      // eslint-disable-next-line no-param-reassign
      visit.divider = null;
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      setVisitDivider(null);
    },
    [mainTimeline, visit, dismissUnreadTarget, setVisitDivider]
  );
  // The offer on screen, for a read the room view asks for (Escape).
  useLayoutEffect(() => {
    if (!mainTimeline) return undefined;
    // eslint-disable-next-line no-param-reassign
    visit.offer = unreadTarget;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.offer === unreadTarget) visit.offer = undefined;
    };
  }, [mainTimeline, visit, unreadTarget]);
  useLayoutEffect(() => {
    // eslint-disable-next-line no-param-reassign
    visit.dismiss = dismissDivider;
    return () => {
      // eslint-disable-next-line no-param-reassign
      if (visit.dismiss === dismissDivider) visit.dismiss = undefined;
    };
  }, [visit, dismissDivider]);
  // A read from anywhere (another device too) lets messages that come while
  // the user is away place a line of their own, and clears any stale offer.
  const wasUnreadRef = useRef(hasUnread);
  useEffect(() => {
    if (wasUnreadRef.current && !hasUnread && !provisional) {
      // eslint-disable-next-line no-param-reassign
      visit.readSinceDivider = true;
      if (unreadTargetRef.current) dismissUnreadTarget();
    }
    wasUnreadRef.current = hasUnread;
  }, [hasUnread, provisional, visit, dismissUnreadTarget]);
  const dividerSeenRef = useRef(false);
  useEffect(() => {
    dividerSeenRef.current = false;
  }, [visitDivider]);
  const checkDividerPassed = useCallback(() => {
    const scroll = scrollRef.current;
    if (!mainTimeline || !scroll || !visitDivider || visitDivider.beforeId === undefined) return;
    const line = contentRef.current?.querySelector<HTMLElement>('[data-new-divider]');
    if (line) {
      const view = scroll.getBoundingClientRect();
      const box = line.getBoundingClientRect();
      if (box.bottom > view.top && box.top < view.bottom) {
        if (document.hasFocus() && document.visibilityState === 'visible') {
          dividerSeenRef.current = true;
        }
        return;
      }
      // Below the view: the user has not come to it.
      if (box.top >= view.bottom) return;
    } else {
      // Not mounted: gone past when its row is above the rows mounted.
      const index = allRowsRef.current.findIndex((row) => row.newDivider);
      if (index < 0 || index >= rangeRef.current.start) return;
    }
    if (dividerSeenRef.current && !hasUnreadRef.current) dismissDivider();
  }, [mainTimeline, visitDivider, dismissDivider, scrollRef, contentRef, allRowsRef, rangeRef]);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || !visitDivider?.beforeId) return undefined;
    let frame = requestAnimationFrame(checkDividerPassed);
    const onChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(checkDividerPassed);
    };
    scroll.addEventListener('scroll', onChange, { passive: true });
    window.addEventListener('focus', onChange);
    document.addEventListener('visibilitychange', onChange);
    return () => {
      cancelAnimationFrame(frame);
      scroll.removeEventListener('scroll', onChange);
      window.removeEventListener('focus', onChange);
      document.removeEventListener('visibilitychange', onChange);
    };
  }, [visitDivider, checkDividerPassed, rows, hasUnread, scrollRef]);

  const reportReadFailure = useContext(ReadFailuresContext);
  const handleMarkAsRead = () => {
    if (!paintedRef.current) return;
    const offer = unreadTargetRef.current;
    const acted = { line: visit.divider };
    const mark = () => {
      // Not asked again by itself (see `useMarkAsRead`).
      const answer = command('timeline.markRead', { ...params, private: hideActivity });
      diagnostics.read('asked', roomId, newestKind(), () => unreadRef.current, answer);
      answer
        .then(() => {
          reportReadFailure(roomSetKey([roomId]), undefined);
          dismissDivider(acted);
          if (unreadTargetRef.current === offer) dismissUnreadTarget();
        })
        .catch((error) => {
          console.error('[RoomTimeline] Failed to mark the room as read:', error);
          if (wasCancelled(error)) return;
          reportReadFailure(roomSetKey([roomId]), {
            message: markAsReadFailure(1, 1),
            retry: mark,
          });
        });
    };
    mark();
  };

  useDocumentFocusChange(
    useCallback(
      (inFocus) => {
        if (inFocus) tryMarkAsRead();
        else ownReadsRef.current?.flush();
      },
      [tryMarkAsRead]
    )
  );

  // ---- acting on messages

  const findItem = useCallback((predicate: (item: EventItem) => boolean): EventItem | undefined => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && predicate(entry)) return entry;
    }
    return undefined;
  }, []);

  // Editing the newest own message with the up arrow.
  const currentItems = useCallback(() => itemsRef.current, []);
  const openedItselfRef = useRef(false);
  const handleEditNewest = useCallback(
    (item: EventItem) => {
      if (focusOpenEdit()) return;
      openedItselfRef.current = false;
      onEdit(item);
    },
    [onEdit]
  );
  useEditNewestOnUp(editor, currentItems, handleEditNewest);

  // A thread has no timeline around an event: an event it has not loaded is
  // looked for further back in it, page by page, as v1.9.3 loaded the
  // thread around it. One the thread does not hold is shown in the room.
  const manualSeekJump = manualSeek?.route === eventId ? manualSeek?.jump : undefined;
  const seekJump = manualSeekJump ?? (inThread && !linkedRow ? routeJump : undefined);
  const seekId = seekJump?.target();
  useEffect(() => {
    if (!seekId || seekJump?.target() !== seekId || status !== 'ready') return undefined;
    const target = findItem((item) => item.eventId === seekId);
    if (target) {
      setManualSeek(undefined);
      if (manualSeekJump) setReveal(manualSeek);
      return undefined;
    }
    if (atStart) {
      // A thread knows its start from what loading older events answered,
      // which can come before those events do. Its root comes with its
      // oldest replies, so once the root is there the thread does not hold
      // the event. Until then each event that arrives looks again, and the
      // jump waits a while in case the root never shows.
      const root = focus.t === 'thread' ? focus.rootId : undefined;
      const toRoom = () =>
        onceStaying(scrollRef.current, () => {
          setManualSeek(undefined);
          onJump(seekId);
        });
      if (!root || findItem((item) => item.eventId === root)) return toRoom();
      let forget: (() => void) | undefined;
      const timer = window.setTimeout(() => {
        if (seekJump.target() === seekId) forget = toRoom();
      }, SEEK_SETTLE_MS);
      return () => {
        window.clearTimeout(timer);
        forget?.();
      };
    }
    // Whoever waits for it is like one who scrolls there: one page ahead.
    if (!loadingBack && !isOlderAwaited(Infinity)) loadOlder(true);
    return undefined;
  }, [
    loadRetry,
    seekId,
    seekJump,
    status,
    items,
    atStart,
    loadingBack,
    focus,
    findItem,
    manualSeek,
    manualSeekJump,
    loadOlder,
    isOlderAwaited,
    onJump,
    setManualSeek,
    setReveal,
    scrollRef,
  ]);

  /** Shows an event: where it stands if it is loaded, around it otherwise. */
  const showEvent = useCallback(
    (targetId: string) => {
      const target = findItem((item) => item.eventId === targetId);
      const request = { route: eventId, jump: timelineJump(targetId) };
      if (!target) {
        // Not among the loaded events: further back in the thread, or the
        // timeline around it.
        if (inThread) setManualSeek(request);
        else onJump(targetId);
        return;
      }
      setReveal(request);
    },
    [eventId, findItem, inThread, onJump, setManualSeek, setReveal]
  );

  const handleOpenReply: MouseEventHandler = useCallback(
    (evt) => {
      const targetId = evt.currentTarget.getAttribute('data-event-id');
      if (targetId) showEvent(targetId);
    },
    [showEvent]
  );

  // Pins and unpins name the messages they were about; a click shows one.
  const parseState = useMemo(
    () =>
      makeStateEventParser({
        memberName: sayName,
        roomName: (id) => rooms.get(id)?.name,
        powerName: (power) => getPowerLevelTag(powerTags, power).name,
        renderEvents: (eventIds) => (
          <EventPreviewList roomId={roomId} eventIds={eventIds} onClick={handleOpenReply} />
        ),
      }),
    [sayName, rooms, powerTags, roomId, handleOpenReply]
  );

  const handleJumpToUnread = () => {
    if (!paintedRef.current) return;
    const target = unreadTarget;
    dismissUnreadTarget();
    if (target) showEvent(target);
  };

  const handleUserClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) return;
      openPersonCard(roomId, userId, evt.currentTarget.getBoundingClientRect());
    },
    [roomId, openPersonCard]
  );

  const handleUsernameClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      evt.preventDefault();
      const userId = evt.currentTarget.getAttribute('data-user-id');
      // Not into an edit being saved.
      if (!userId || isEditorLocked(editor)) return;
      const name = nameOf(userId);
      editor.insertNode(
        createMentionElement(userId, name.startsWith('@') ? name : `@${name}`, userId === account)
      );
      ReactEditor.focus(editor);
      moveCursor(editor);
    },
    [account, nameOf, editor]
  );

  // As in v1.9.3, a reply goes into the thread of the message it answers, or,
  // with `startThread` ("Reply in thread"), into the thread that starts at it.
  const handleReply = useCallback(
    (item: EventItem, startThread?: boolean) => {
      if (editId && mobileOrTablet()) return;
      const reply = replyDraftOf(item, startThread);
      if (!reply) return;
      setReplyDraft(reply);
      setTimeout(() => ReactEditor.focus(editor), 100);
    },
    [setReplyDraft, editor, editId]
  );

  const offersReply = canMessage && !room.tombstoned && !(editId && mobileOrTablet());

  const handleReactionToggle = useCallback(
    (itemId: string, key: string, shortcode?: string, source?: 'join') => {
      // Joining a reaction someone else gave counts for less among the emoji
      // the user uses most than choosing one.
      const join = source === 'join' || undefined;
      const given = findItem((item) => item.id === itemId)
        ?.reactions.find((reaction) => reaction.key === key)
        ?.senders.some(({ userId }) => userId === account);
      command('timeline.react', { ...params, itemId, key, shortcode, join }).catch((error) => {
        if (wasCancelled(error)) return;
        console.error('[RoomTimeline] Failed to react:', error);
        const what = given ? 'Couldn’t remove your reaction' : 'Your reaction was not sent';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, params, findItem, account, pushNotice]
  );

  const handleEdit = useCallback(
    (item?: EventItem) => {
      openedItselfRef.current = false;
      onEdit(item);
      if (!item) ReactEditor.focus(editor);
    },
    [editor, onEdit]
  );

  const pinnedIds = details.pinnedEventIds;
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const handlePinToggle = useCallback(
    (targetId: string) => {
      const pin = !pinnedIds.includes(targetId);
      command('room.setPinned', { roomId, eventId: targetId, pinned: pin }).catch((error) => {
        console.error('[RoomTimeline] Failed to change the pinned messages:', error);
        if (wasCancelled(error)) return;
        const what = pin ? 'The message was not pinned' : 'The message was not unpinned';
        pushNotice(failureText(what, error), 'error');
      });
    },
    [command, roomId, pinnedIds, pushNotice]
  );

  // The message being edited comes into view, its rows mounted first if the
  // window was elsewhere.
  const editShownRef = useRef<string>(undefined);
  const quietEditRef = useRef<string>(undefined);
  useEffect(() => {
    if (!editId) {
      editShownRef.current = undefined;
      return;
    }
    if (editShownRef.current === editId) return;
    const element = contentRef.current?.querySelector<HTMLElement>(
      `[data-item-id="${CSS.escape(editId)}"]`
    );
    // One opened again in a view that shows another event is not gone to.
    if (quietEditRef.current === editId) {
      editShownRef.current = editId;
      return;
    }
    if (element) {
      editShownRef.current = editId;
      element.scrollIntoView({ block: 'nearest' });
      return;
    }
    const index = allRows.findIndex(
      (row) => row.item.id === editId || !!row.images?.some((image) => image.id === editId)
    );
    if (index < 0) {
      editShownRef.current = editId;
      return;
    }
    showRowsAround(index);
  }, [editId, rows, allRows, showRowsAround, contentRef]);

  // An edit left open. It opens by itself only as its view is first drawn,
  // before a key can reach the page, and not if anything was written there
  // meanwhile. Otherwise it waits, and a line at the message box offers to go
  // on with it: no letter changes the message it goes to between two others.
  const store = useStore();
  const editDraftsAtom = roomIdToEditDraftsAtomFamily(viewDraftKey);
  const editDrafts = useAtomValue(editDraftsAtom);
  const hasMessageBox = canMessage && !room.tombstoned;
  /** The edit that was open ended with its message, and the user has not been told. */
  const deletedUntoldRef = useRef(false);
  const drawnRef = useRef<{ params: typeof params; eventId?: string }>(undefined);
  const [editWaits, setEditWaits] = useState(false);
  const openKeptEdit = useCallback(
    (kept: IEditDraft, item: EventItem, byItself: boolean) => {
      renameEdit(store, viewDraftKey, kept, item);
      if (kept.before !== editedTextOf(item)) {
        pushNotice(CHANGED_MEANWHILE);
      }
      quietEditRef.current = byItself && eventId ? item.id : undefined;
      openedItselfRef.current = byItself;
      onEdit(item, byItself);
    },
    [store, viewDraftKey, eventId, onEdit, pushNotice]
  );
  /** The edit cannot go on: its words are the user's to use otherwise. */
  const giveUpEdit = useCallback(
    (kept: IEditDraft, why: string, noticeStatus?: NoticeStatus) => {
      forgetEdit(store, viewDraftKey, kept);
      const textAtom = roomIdToMsgDraftAtomFamily(viewDraftKey);
      let told = why;
      if (wordsToMessageBox(store, textAtom, editor, kept.text)) {
        told += hasMessageBox
          ? ' Your text is now in the message box.'
          : ' Your text is in your draft.';
      }
      pushNotice(told, noticeStatus);
    },
    [store, viewDraftKey, editor, hasMessageBox, pushNotice]
  );
  useLayoutEffect(() => {
    if (status !== 'ready') return;
    // Another address closes the edit, also where the messages stay the same.
    const drawn = drawnRef.current;
    const firstDrawn = drawn?.params !== params || drawn.eventId !== eventId;
    drawnRef.current = { params, eventId };
    setEditWaits(false);
    // The editor of the view before this one has kept its words just now.
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (editId || !keptEdit) return;
    const giveUp = (why: string) => giveUpEdit(keptEdit, why);
    // The line is there unless the edit opens.
    setEditWaits(true);
    const asked =
      !!keptEdit.eventId &&
      visit.soughtEdit === keptEdit.eventId &&
      (inThread || focusedEventId === keptEdit.eventId);
    const written = writtenSinceOpened(editor);
    const item = messageOfEdit(keptEdit, items);
    if (!item) {
      if (!inThread && !eventId && (!keptEdit.eventId || focusedEventId === keptEdit.eventId)) {
        giveUp('You can’t edit this message anymore.');
      }
      return;
    }
    if (item.body.t === 'redacted') {
      deletedUntoldRef.current = false;
      giveUp('The message was deleted.');
      return;
    }
    // On a phone the message box is where a message is edited.
    if (!canEditMessage(item) || (mobileOrTablet() && !hasMessageBox)) {
      giveUp('You can’t edit this message anymore.');
      return;
    }
    // The message says it already: saved in another way meanwhile.
    if (!changesMessage(account, item, keptEdit.text, isMarkdown)) {
      forgetEdit(store, viewDraftKey, keptEdit);
      return;
    }
    if (asked) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = undefined;
      // Written since it was asked for: the box keeps the keys.
      if (!written) openKeptEdit(keptEdit, item, false);
      else if (!mobileOrTablet()) openKeptEdit(keptEdit, item, true);
      return;
    }
    const inUse = written || (mobileOrTablet() && (messageBoxHasFocus() || overlayOpen()));
    // Without a message box there is nothing else to write in, and no line.
    if (!hasMessageBox || (firstDrawn && !inUse)) openKeptEdit(keptEdit, item, true);
  }, [
    account,
    editId,
    editor,
    eventId,
    focusedEventId,
    hasMessageBox,
    inThread,
    isMarkdown,
    items,
    editDrafts,
    editDraftsAtom,
    giveUpEdit,
    openKeptEdit,
    params,
    status,
    store,
    viewDraftKey,
    visit,
  ]);
  useLayoutEffect(() => {
    onEditWaits(editWaits && !editId ? viewDraftKey : undefined);
    return () => onEditWaits(undefined);
  }, [editId, editWaits, viewDraftKey, onEditWaits]);
  const continueEdit = useCallback(() => {
    const [keptEdit] = store.get(editDraftsAtom).slice(-1);
    if (!keptEdit) return;
    const item = messageOfEdit(keptEdit, itemsRef.current);
    if (item) {
      openKeptEdit(keptEdit, item, false);
    } else if (keptEdit.eventId) {
      // eslint-disable-next-line no-param-reassign
      visit.soughtEdit = keptEdit.eventId;
      messageBoxOpened(editor);
      showEvent(keptEdit.eventId);
    }
  }, [editDraftsAtom, editor, openKeptEdit, showEvent, store, visit]);
  useImperativeHandle(
    ref,
    () => ({ restoreAfterResize, showSent: handleJumpToLatest, continueEdit }),
    [restoreAfterResize, handleJumpToLatest, continueEdit]
  );

  // An update's reload opens the room where the user was reading, unless
  // that is the newest messages, where it opens anyway.
  useEffect(
    () =>
      onUpdateReload(() => {
        const anchor = anchorRef.current;
        if (inThread || eventId || followingRef.current || !anchor) return undefined;
        const item = itemsRef.current.find((entry) => entry.id === anchor.id);
        if (item?.kind !== 'event' || !item.eventId) return undefined;
        const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(anchor.id)}"]`);
        const words = row ? wordsIn(row) : undefined;
        return { position: { account, roomId, eventId: item.eventId, top: anchor.top, words } };
      }),
    [account, roomId, inThread, eventId, anchorRef, followingRef, contentRef]
  );

  // A message deleted while it is being edited can no longer be changed: the
  // edit ends, and the user is told why: above, if there are words to keep.
  // The message is followed by its event ID too: the timeline may give the
  // removed message a new item.
  const editEventIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!editId) {
      editEventIdRef.current = undefined;
      if (deletedUntoldRef.current) pushNotice('The message was deleted.');
      deletedUntoldRef.current = false;
      return;
    }
    const byId = items.find((entry) => entry.kind === 'event' && entry.id === editId);
    if (byId?.kind === 'event' && byId.eventId) editEventIdRef.current = byId.eventId;
    const editEventId = editEventIdRef.current;
    const edited =
      byId ??
      (editEventId
        ? items.find((entry) => entry.kind === 'event' && entry.eventId === editEventId)
        : undefined);
    if (edited?.kind !== 'event') return;
    if (edited.body.t !== 'redacted') {
      onEditedItem(edited);
      return;
    }
    deletedUntoldRef.current = true;
    onEdit(undefined);
  }, [editId, items, onEdit, onEditedItem, pushNotice]);

  useLayoutEffect(() => {
    // Not after the user has scrolled on.
    if (!onLinkedRead || !eventId || routeJump.target() !== eventId) return;
    const linked = findItem((item) => item.eventId === eventId);
    if (linked) onLinkedRead(linked);
  }, [onLinkedRead, eventId, items, findItem, routeJump]);

  // If the live page cannot reach the address, ask for a focused timeline.
  useEffect(() => {
    if (!eventId || !live || inThread || status !== 'ready' || loadingBack) return;
    // A jump the user canceled by scrolling is not taken up again.
    if (routeJump.target() !== eventId) return;
    if (placedLinkRef.current !== eventId && !findItem((item) => item.eventId === eventId)) {
      onJump(eventId);
    }
  }, [
    eventId,
    live,
    inThread,
    status,
    loadingBack,
    items,
    findItem,
    onJump,
    routeJump,
    placedLinkRef,
  ]);

  // A timeline around an event that cannot be had (the event is gone, or
  // out of reach) gives way to the live one, and the user is told.
  const streamError = useStreamError('timeline', params, account);
  useEffect(() => {
    if (live || status !== 'ended') return undefined;
    return onceStaying(scrollRef.current, () => {
      if (streamError && !wasCancelled(streamError)) {
        const lost = store.get(editDraftsAtom).find((kept) => kept.eventId === focusedEventId);
        if (lost && isGone(streamError)) {
          giveUpEdit(lost, 'The original message is no longer available.', 'error');
        } else pushNotice(unreachableText(streamError), 'error');
      }
      onJump(undefined);
    });
  }, [
    live,
    status,
    streamError,
    onJump,
    pushNotice,
    editDraftsAtom,
    focusedEventId,
    giveUpEdit,
    store,
    scrollRef,
  ]);

  // A thread that cannot be opened is tried again by itself: told of once.
  const toldThreadRef = useRef<typeof params>(undefined);
  useEffect(() => {
    if (!inThread || status !== 'ended' || toldThreadRef.current === params) return;
    if (!streamError || wasCancelled(streamError)) return;
    toldThreadRef.current = params;
    pushNotice(failureText('The thread could not be opened', streamError), 'error');
  }, [inThread, status, streamError, params, pushNotice]);

  const mayEditTakeFocus = useCallback(() => !openedItselfRef.current, []);

  // ---- rendering

  const ctx = useMemo<TimelineRowContext>(
    () => ({
      account,
      roomId,
      focus,
      showHidden,
      messageSpacing,
      messageLayout,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      hideActivity,
      showDeveloperTools,
      mediaAutoLoad,
      showUrlPreview,
      htmlReactParserOptions,
      linkifyOpts,
      senderLook,
      hour24Clock,
      dateFormatString,
      nameOf,
      nameShared,
      sayName,
      parseState,
      onUserClick: handleUserClick,
      onUsernameClick: handleUsernameClick,
      onReply: handleReply,
      offersReply,
      onReactionToggle: handleReactionToggle,
      onEdit: handleEdit,
      mayEditTakeFocus,
      onPinToggle: handlePinToggle,
      // A thread has no threads of its own.
      onOpenThread: inThread ? undefined : onOpenThread,
      onOpenReply: handleOpenReply,
      onToggleHiddenContent: handleHiddenContentToggle,
      onImageViewerRequest: imageViewer.open,
      thumbnailPreference,
      wrapImageGroups,
    }),
    [
      roomId,
      focus,
      showHidden,
      messageSpacing,
      messageLayout,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      hideActivity,
      showDeveloperTools,
      mediaAutoLoad,
      showUrlPreview,
      htmlReactParserOptions,
      linkifyOpts,
      senderLook,
      hour24Clock,
      dateFormatString,
      nameOf,
      nameShared,
      sayName,
      parseState,
      handleUserClick,
      handleUsernameClick,
      handleReply,
      offersReply,
      handleReactionToggle,
      handleEdit,
      mayEditTakeFocus,
      handlePinToggle,
      inThread,
      onOpenThread,
      handleOpenReply,
      handleHiddenContentToggle,
      account,
      imageViewer.open,
      thumbnailPreference,
      wrapImageGroups,
    ]
  );

  const spaceBelow = place.fromBottom && <div ref={place.spaceRef} data-space-below />;

  return (
    <ShownEventsContext.Provider value={shownEvents}>
      <TimelineFrame
        scrollRef={scrollRef}
        contentRef={contentRef}
        place={place}
        onScroll={handleScroll}
        loading={status !== 'ready'}
        placed={positioned}
        live={live}
        over={
          <>
            {unreadTarget && focus.t === 'live' && (
              <UnreadFloat onJump={handleJumpToUnread} onMarkAsRead={handleMarkAsRead} />
            )}
            {(!following || !live) && <LatestFloat onJump={handleJumpToLatest} />}
            {imageViewer.viewer}
            <MessageViewerRenderer />
            <EncUrlPreviewPrompt encrypted={room.encrypted} />
          </>
        }
      >
        {!showPlaceholders && atRoomStart && !inThread && (
          <TimelineIntro
            room={room}
            details={details}
            direct={direct}
            messageLayout={messageLayout}
          />
        )}
        {showOlderFailed && (
          <OlderFailed
            messageSpacing={messageSpacing}
            loadingBack={loadingBack}
            retryOlder={retryOlder}
          />
        )}
        {showPlaceholders && (
          <OlderPlaceholders
            messageLayout={messageLayout}
            observe={status === 'ready' ? observeBackAnchor : undefined}
          />
        )}

        <TimelineRows
          rows={rows}
          showHidden={showHidden}
          messageLayout={messageLayout}
          messageSpacing={messageSpacing}
          timeZone={timeZone}
          dateFormatString={dateFormatString}
          gapLoading={gapLoading}
          gapFailed={gapFailed}
          gapObserverRef={gapObserverRef}
          retryGap={retryGap}
          highlightId={highlightId}
          editId={editId}
          isHiddenContentVisible={isHiddenContentVisible}
          ctx={ctx}
        />
        {showNewerPlaceholder && (
          <NewerPlaceholder messageLayout={messageLayout} observe={observeFrontAnchor}>
            {spaceBelow}
          </NewerPlaceholder>
        )}
        {!showNewerPlaceholder && spaceBelow}
      </TimelineFrame>
    </ShownEventsContext.Provider>
  );
}
