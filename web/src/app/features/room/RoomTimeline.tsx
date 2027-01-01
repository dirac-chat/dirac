import React, {
  Ref,
  RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { Editor } from 'slate';
import {
  useAccount,
  useCommand,
  useSignIn,
  useStreamError,
  useStreamList,
  useStreamStatus,
} from '../../../backend/hooks';
import { EventItem, Focus, RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { ShownEventsContext } from '../../components/message';
import { useMadeFor } from '../../hooks/useMadeFor';
import { usePushNotice } from '../../hooks/useNotice';
import { OwnPermissions } from '../../hooks/useRoomDetails';
import { useSteady } from '../../hooks/useSteady';
import { useSetting, useTimeZone } from '../../state/preferences';
import { draftKey } from '../../state/room/roomInputDrafts';
import { onUpdateReload } from '../../state/updateCarry';
import { mobileOrTablet } from '../../utils/user-agent';
import { EncUrlPreviewPrompt } from './EncUrlPreviewPrompt';
import { MessageViewerRenderer } from './message/MessageViewerRenderer';
import { BeforeDrawn } from './timeline/BeforeDrawn';
import { eventIn } from './timeline/eventIn';
import { TimelineLiveHandoff } from './timeline/handoff';
import { MessageFrame } from './timeline/MessageFrame';
import { useOpeningSearch } from './timeline/openingSearch';
import { RoomStart } from './timeline/RoomStart';
import { TimelineParams, wordsIn } from './timeline/shared';
import { OlderFailed } from './timeline/TimelineDividers';
import { LatestFloat, UnreadFloat } from './timeline/TimelineFloats';
import { NewerPlaceholder, OlderPlaceholders } from './timeline/TimelinePlaceholders';
import { TimelineRows } from './timeline/TimelineRows';
import { useGoToMessage } from './timeline/useGoToMessage';
import { useNewMessagesLine } from './timeline/useNewMessagesLine';
import { useNamesIn, usePinned, useRowContext } from './timeline/useRowContext';
import { useRowPresses } from './timeline/useRowPresses';
import { useRowWindow } from './timeline/useRowWindow';
import { useDeletedEdit, useKeptEdit, useNewestEdit } from './timeline/useTimelineEdits';
import { useTimelineOpening } from './timeline/useTimelineOpening';
import { useTimelinePages } from './timeline/useTimelinePages';
import { useTimelineReading } from './timeline/useTimelineReading';
import { useTimelineRows } from './timeline/useTimelineRows';
import { useTimelineScroll } from './timeline/useTimelineScroll';
import { useUnavailable } from './timeline/useUnavailable';
import { useViewPlace } from './timeline/useViewPlace';
import { useTimelineImageViewer } from './timelineImageViewer';
import { RoomVisit, TimelineRow, reachedStart } from './timelineRows';
import { useEdgeReached } from './useEdgeReached';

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

/** In place of the rows of a thread that is still searched for the message it opens at. */
const NO_ROWS: TimelineRow[] = [];
/** Nothing is an exception yet to whether deleted messages show what they said. */
const NO_EXCEPTIONS: ReadonlySet<string> = new Set();

/**
 * The messages of a room, of a thread, or around one message. It is made anew
 * for another list of them.
 */
export function RoomTimeline(props: RoomTimelineProps) {
  const { ref, room, details, permissions, direct, focus, showHidden, visit, eventId } = props;
  const { onJump, onLinkedRead, liveHandoff, onOpenThread, roomInputRef, editor } = props;
  const { editId, onEdit, onEditedItem, onEditWaits } = props;
  const { onHold, onReady, onPainted, onClosed } = props;
  const { roomId } = room;
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  const pushNotice = usePushNotice();

  const live = focus.t !== 'event';
  const rootId = focus.t === 'thread' ? focus.rootId : undefined;
  const inThread = rootId !== undefined;
  const focusedEventId = focus.t === 'event' ? focus.eventId : undefined;
  const viewDraftKey = draftKey(account, roomId, rootId, signIn);

  const [messageLayout] = useSetting('messageLayout');
  const [messageSpacing] = useSetting('messageSpacing');
  const [dateFormatString] = useSetting('dateFormat');
  const [isMarkdown] = useSetting('markdown');
  const [activity] = useSetting('activity');
  const [showMembership] = useSetting('showMembership');
  const [showProfileChanges] = useSetting('showProfileChanges');
  const [showDeleted] = useSetting('showDeleted');
  const timeZone = useTimeZone();
  const hideMembershipEvents = !showMembership;
  const hideNickAvatarEvents = !showProfileChanges;

  // --- The list -----------------------------------------------------------------

  // By this object the hooks know that it is the same timeline still.
  const params = useMemo(
    (): TimelineParams => ({ roomId, focus, showHidden }),
    [roomId, focus, showHidden]
  );
  const items = useStreamList('timeline', params, account);
  const status = useStreamStatus('timeline', params, account);
  const error = useStreamError('timeline', params, account);
  // Read by what comes between two drawings as well.
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const oldest = useEdgeReached(params, items, 1);
  const hasStart = reachedStart(items);
  const atStart = hasStart || oldest.answered;
  const startShown =
    hasStart || oldest.joined || (oldest.answered && eventIn(items, rootId) !== undefined);

  // --- The rows, and where the view is among them -----------------------------------
  // Most of these act as a drawing is done, and count on those above to have acted.

  const unreadLine = useNewMessagesLine({ account, room, details, focus, visit, items, status });
  const madeRows = useTimelineRows({
    items,
    showHidden,
    inThread,
    divider: unreadLine.rowDivider,
    editId,
    hideMembershipEvents,
    hideNickAvatarEvents,
  });
  const { searching, seekInstead } = useOpeningSearch(inThread, eventId, items);
  const allRows = searching ? NO_ROWS : madeRows;

  const win = useRowWindow({ params, allRows, live, editId });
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
  const pages = useTimelinePages({
    command,
    room,
    params,
    items,
    allRows,
    live,
    atStart,
    startShown,
    askOldest: oldest.ask,
    isOldestKnown: oldest.isAnswered,
    syncCounting: unreadLine.syncCounting,
    win,
    viewPlace,
  });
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
  const reading = useTimelineReading({
    command,
    room,
    details,
    params,
    items,
    status,
    live,
    inThread,
    visit,
    dismissKey: JSON.stringify([account, signIn, roomId]),
    hideActivity: !activity,
    hideMembershipEvents,
    hideNickAvatarEvents,
    itemsRef,
    unreadLine,
    win,
    viewPlace,
    pages,
    opening,
  });

  // --- What the rows do ---------------------------------------------------------------

  const { openedItselfRef } = useNewestEdit({ editor, onEdit, itemsRef, searching });
  const { goTo, onPress: onOpenReply } = useGoToMessage({
    items,
    itemsRef,
    status,
    eventId,
    rootId,
    atStart,
    onJump,
    seekInstead,
    viewPlace,
    pages,
  });

  const names = useNamesIn(roomId);
  const pinned = usePinned(details);
  const mayWrite = permissions.event('m.room.message');
  const hasMessageBox = mayWrite && !room.tombstoned;
  const offersReply = hasMessageBox && !(editId !== undefined && mobileOrTablet());
  const ownPresses = useRowPresses({
    params,
    itemsRef,
    editor,
    viewDraftKey,
    offersReply,
    hasMessageBox,
    pinned,
    nameOf: names.nameOf,
    onEdit,
    openedItselfRef,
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
    canMessage: mayWrite,
    isMarkdown,
    viewDraftKey,
    editor,
    editId,
    onEdit,
    onEditWaits,
    openedItselfRef,
    showEvent: goTo,
    itemsRef,
    win,
    viewPlace,
  });
  const { store, editDraftsAtom, deletedUntoldRef, giveUpEdit, continueEdit } = keptEdit;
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

  // --- The timeline itself --------------------------------------------------------------

  const { scrollRef, contentRef, anchorRef, placedLinkRef, routeJump } = viewPlace;
  const { loadingBack } = pages;

  // An update's reload opens the room where the user is reading then.
  const whereOneReads = useSteady(() => {
    if (inThread || eventId || (live && win.followingRef.current)) return undefined;
    const anchor = anchorRef.current;
    const item = items.find(({ id }) => id === anchor?.id);
    if (!anchor || item?.kind !== 'event' || !item.eventId) return undefined;
    const row = contentRef.current?.querySelector(`[data-item-id="${CSS.escape(item.id)}"]`);
    const words = row ? wordsIn(row) : undefined;
    return { position: { account, roomId, eventId: item.eventId, top: anchor.top, words } };
  });
  useEffect(() => onUpdateReload(whereOneReads), [whereOneReads]);

  const linkedItem = useMemo(() => eventIn(items, eventId), [items, eventId]);
  useLayoutEffect(() => {
    if (linkedItem && routeJump.target() === eventId) onLinkedRead?.(linkedItem);
  }, [linkedItem, routeJump, eventId, onLinkedRead]);

  // The newest messages do not go back to the one the address names.
  useEffect(() => {
    if (focus.t !== 'live' || status !== 'ready' || loadingBack || linkedItem) return;
    if (!eventId || routeJump.target() !== eventId || placedLinkRef.current === eventId) return;
    onJump(eventId);
  }, [focus, status, loadingBack, linkedItem, items, eventId, routeJump, placedLinkRef, onJump]);

  useUnavailable({
    status,
    error,
    isPlaced: viewPlace.positioned,
    focusedEventId,
    inThread,
    scrollRef,
    onJumpToLatest: () => onJump(),
    giveUpEditOf: (goneId) => {
      const kept = store.get(editDraftsAtom).find((edit) => edit.eventId === goneId);
      if (kept) giveUpEdit(kept, 'The original message is no longer available.', 'error');
      return kept !== undefined;
    },
  });

  // Messages that are to show what they said before, or not to, against the setting.
  const [exceptions, changeExceptions] = useMadeFor(`${showDeleted}`, () => NO_EXCEPTIONS);
  const isHiddenContentVisible = (id: string | undefined) =>
    id !== undefined && exceptions.has(id) !== showDeleted;
  const onToggleHiddenContent = useSteady((id: string) =>
    changeExceptions((last) => {
      const next = new Set(last);
      if (!next.delete(id)) next.add(id);
      return next;
    })
  );

  const imageViewer = useTimelineImageViewer(items, roomId);
  const onImageViewerRequest = useSteady(imageViewer.open);
  const mayEditTakeFocus = useCallback(() => !openedItselfRef.current, [openedItselfRef]);
  const presses = useMemo(
    () => ({
      ...ownPresses,
      onOpenReply,
      mayEditTakeFocus,
      onToggleHiddenContent,
      onImageViewerRequest,
    }),
    [ownPresses, onOpenReply, mayEditTakeFocus, onToggleHiddenContent, onImageViewerRequest]
  );
  const ctx = useRowContext({
    room,
    details,
    permissions,
    direct,
    params,
    names,
    pinned,
    offersReply,
    onOpenThread: inThread ? undefined : onOpenThread,
    presses,
  });

  const { restoreAfterResize, handleJumpToLatest } = opening;
  useImperativeHandle(
    ref,
    () => ({ restoreAfterResize, showSent: handleJumpToLatest, continueEdit }),
    [restoreAfterResize, handleJumpToLatest, continueEdit]
  );

  const shownEvents = useMemo(
    () =>
      new Map(
        items.flatMap((item) =>
          item.kind === 'event' && item.eventId ? [[item.eventId, item] as const] : []
        )
      ),
    [items]
  );

  const { unreadTarget, dismissUnreadTarget, handleMarkAsRead } = reading;
  const jumpToUnread = () => {
    if (!unreadTarget || !opening.paintedRef.current) return;
    dismissUnreadTarget();
    goTo(unreadTarget);
  };

  const { place } = viewPlace;
  const isReady = status === 'ready';
  const spaceBelow = place.fromBottom && <div ref={place.spaceRef} data-space-below />;
  return (
    <ShownEventsContext.Provider value={shownEvents}>
      <MessageFrame
        scrollRef={scrollRef}
        contentRef={contentRef}
        place={place}
        onScroll={scrolling.handleScroll}
        isLoading={!isReady || searching}
        isPlaced={viewPlace.positioned}
        isLive={live}
        over={
          <>
            {/* Another function at each drawing, which is how it hears of it. */}
            <BeforeDrawn act={() => viewPlace.noteUntold()} />
            {focus.t === 'live' && unreadTarget && (
              <UnreadFloat onJump={jumpToUnread} onMarkAsRead={handleMarkAsRead} />
            )}
            {(!live || !win.following || searching) && <LatestFloat onJump={handleJumpToLatest} />}
            {imageViewer.viewer}
            <MessageViewerRenderer />
            <EncUrlPreviewPrompt encrypted={room.encrypted} />
          </>
        }
      >
        {hasStart && !opening.showPlaceholders && !inThread && (
          <RoomStart room={room} details={details} direct={direct} messageLayout={messageLayout} />
        )}
        {opening.showOlderFailed && (
          <OlderFailed
            messageSpacing={messageSpacing}
            loadingBack={loadingBack}
            retryOlder={pages.retryOlder}
          />
        )}
        {opening.showPlaceholders && (
          <OlderPlaceholders
            messageLayout={messageLayout}
            observe={isReady ? opening.watchOlder : undefined}
          />
        )}
        <TimelineRows
          rows={win.rows}
          showHidden={showHidden}
          messageLayout={messageLayout}
          messageSpacing={messageSpacing}
          timeZone={timeZone}
          dateFormatString={dateFormatString}
          gapLoading={pages.gapLoading}
          gapFailed={pages.gapFailed}
          gapObserverRef={pages.gapObserverRef}
          retryGap={pages.retryGap}
          highlightId={viewPlace.highlightId}
          editId={editId}
          isHiddenContentVisible={isHiddenContentVisible}
          ctx={ctx}
        />
        {opening.showNewerPlaceholder ? (
          <NewerPlaceholder
            messageLayout={messageLayout}
            observe={isReady ? opening.watchNewer : undefined}
          >
            {spaceBelow}
          </NewerPlaceholder>
        ) : (
          spaceBelow
        )}
      </MessageFrame>
    </ShownEventsContext.Provider>
  );
}
