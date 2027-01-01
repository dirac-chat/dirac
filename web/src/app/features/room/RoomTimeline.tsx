import React, {
  Ref,
  RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Editor } from 'slate';
import {
  EventPreviewList,
  ShownEventsContext,
  ImageThumbnailPreference,
} from '../../components/message';
import { useSetting, useTimeZone } from '../../state/preferences';
import { onceStaying } from '../../state/leftRoom';
import { onUpdateReload } from '../../state/updateCarry';
import { MessageViewerRenderer } from './message/MessageViewerRenderer';
import { makeStateEventParser } from './stateEventParser';
import { draftKey } from '../../state/room/roomInputDrafts';
import { useRoomMediaAutoLoad } from '../../state/hooks/hiddenMedia';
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
  ImageRole,
  RoomVisit,
  TimelineRow,
  buildRows,
  groupImages,
  reachedStart,
} from './timelineRows';
import { usePushNotice } from '../../hooks/useNotice';
import { failureText } from '../../utils/failureText';
import { wasCancelled } from '../../utils/quietRetry';
import { getCachedMessage } from '../../plugins/message-cache';
import { useTimelineImageViewer } from './timelineImageViewer';
import { BeforeDrawn } from './timeline/BeforeDrawn';
import { OlderFailed } from './timeline/TimelineDividers';
import { UnreadFloat, LatestFloat } from './timeline/TimelineFloats';
import { TimelineFrame, TimelineIntro } from './timeline/TimelineFrame';
import { OlderPlaceholders, NewerPlaceholder } from './timeline/TimelinePlaceholders';
import { TimelineRows } from './timeline/TimelineRows';
import { TimelineLiveHandoff } from './timeline/handoff';
import { useOpeningSearch } from './timeline/openingSearch';
import { TimelineRowContext } from './timeline/rowContext';
import { wordsIn } from './timeline/shared';
import { useNewMessagesLine } from './timeline/useNewMessagesLine';
import { useRowActions } from './timeline/useRowActions';
import { useRowWindow } from './timeline/useRowWindow';
import { useShowEvent } from './timeline/useShowEvent';
import { useNewestEdit, useKeptEdit, useDeletedEdit } from './timeline/useTimelineEdits';
import { useTimelineOpening } from './timeline/useTimelineOpening';
import { useTimelinePages } from './timeline/useTimelinePages';
import { useTimelineReading } from './timeline/useTimelineReading';
import { useTimelineScroll } from './timeline/useTimelineScroll';
import { useViewPlace } from './timeline/useViewPlace';

/** Whether the error says that a message is not there, or not for the user. */
const isGone = (error: BackendError): boolean =>
  ['not_found', 'bad_request'].includes(error.code) ||
  ['M_NOT_FOUND', 'M_FORBIDDEN'].includes(error.errcode ?? '');
/** What the user reads when the message a link or a quote leads to cannot be shown. */
const unreachableText = (error: BackendError): string =>
  isGone(error)
    ? 'The message could not be found.'
    : failureText('The message could not be shown', error);

const NO_ROWS: TimelineRow[] = [];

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
  const { rowDivider, syncCounting } = unreadLine;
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
  const searching = useOpeningSearch(inThread, eventId, items);
  const allRows = searching ? NO_ROWS : grouped.rows;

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
  const { following, followingRef, rows } = win;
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
    routeJump,
    noteUntold,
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
  const { loadingBack, retryOlder, gapLoading, gapFailed, gapObserverRef, retryGap } = pages;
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
  const opening = useTimelineOpening({
    account,
    roomId,
    params,
    items,
    allRows,
    status,
    live,
    eventId,
    searching,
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
  const {
    paintedRef,
    observeBackAnchor,
    observeFrontAnchor,
    showPlaceholders,
    showNewerPlaceholder,
    showOlderFailed,
    restoreAfterResize,
    handleJumpToLatest,
  } = opening;
  const { unreadTarget, dismissUnreadTarget, handleMarkAsRead } = useTimelineReading({
    command,
    room,
    details,
    params,
    items,
    status,
    live,
    inThread,
    visit,
    dismissKey,
    hideActivity,
    hideMembershipEvents,
    hideNickAvatarEvents,
    itemsRef,
    unreadLine,
    win,
    viewPlace,
    pages,
    opening,
  });

  // ---- acting on messages

  const findItem = useCallback((predicate: (item: EventItem) => boolean): EventItem | undefined => {
    const all = itemsRef.current;
    for (let index = all.length - 1; index >= 0; index -= 1) {
      const entry = all[index];
      if (entry.kind === 'event' && predicate(entry)) return entry;
    }
    return undefined;
  }, []);

  const { openedItselfRef } = useNewestEdit({ editor, onEdit, itemsRef, searching });
  const { showEvent, handleOpenReply } = useShowEvent({
    focus,
    items,
    status,
    inThread,
    atStart,
    eventId,
    onJump,
    findItem,
    viewPlace,
    pages,
  });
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

  const {
    handleUserClick,
    handleUsernameClick,
    handleReply,
    offersReply,
    handleReactionToggle,
    handleEdit,
    pinned,
    handlePinToggle,
  } = useRowActions({
    account,
    command,
    pushNotice,
    params,
    room,
    details,
    canMessage,
    viewDraftKey,
    editor,
    editId,
    onEdit,
    openedItselfRef,
    findItem,
    nameOf,
  });
  const keptEdit = useKeptEdit({
    account,
    pushNotice,
    room,
    params,
    items,
    allRows,
    status,
    visit,
    inThread,
    focusedEventId,
    eventId,
    canMessage,
    isMarkdown,
    viewDraftKey,
    editor,
    editId,
    onEdit,
    onEditWaits,
    openedItselfRef,
    showEvent,
    itemsRef,
    win,
    viewPlace,
  });
  const { store, editDraftsAtom, deletedUntoldRef, giveUpEdit, continueEdit } = keptEdit;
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

  useDeletedEdit({
    pushNotice,
    items,
    editId,
    onEdit,
    onEditedItem,
    deletedUntoldRef,
    openedItselfRef,
    editShownRef: keptEdit.editShownRef,
  });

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

  const mayEditTakeFocus = useCallback(() => !openedItselfRef.current, [openedItselfRef]);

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
        loading={status !== 'ready' || searching}
        placed={positioned}
        live={live}
        over={
          <>
            <BeforeDrawn act={() => noteUntold()} />
            {unreadTarget && focus.t === 'live' && (
              <UnreadFloat onJump={handleJumpToUnread} onMarkAsRead={handleMarkAsRead} />
            )}
            {(!following || !live || searching) && <LatestFloat onJump={handleJumpToLatest} />}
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
