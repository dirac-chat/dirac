import React, {
  MouseEventHandler,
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
import { ReactEditor } from 'slate-react';
import { Editor } from 'slate';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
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
import { timelineJump } from './timelineJump';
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
import { ImageRole, RoomVisit, buildRows, groupImages, reachedStart } from './timelineRows';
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
import { wordsIn } from './timeline/shared';
import { useNewMessagesLine } from './timeline/useNewMessagesLine';
import { useRowWindow } from './timeline/useRowWindow';
import { useTimelineOpening } from './timeline/useTimelineOpening';
import { useTimelinePages } from './timeline/useTimelinePages';
import { useTimelineReading } from './timeline/useTimelineReading';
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

/** How long a thread's seek, at the thread's start, waits for the thread's
 * root before it shows the event in the room anyway. */
const SEEK_SETTLE_MS = 3000;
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
  const { following, followingRef, rows, showRowsAround } = win;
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
  const opening = useTimelineOpening({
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
