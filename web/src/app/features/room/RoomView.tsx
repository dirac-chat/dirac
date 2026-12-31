import React, {
  CSSProperties,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Box, Text, config, toRem } from 'folds';
import { useLocation } from 'react-router-dom';
import { Editor, Transforms } from 'slate';
import { ReactEditor } from 'slate-react';
import { flushSync } from 'react-dom';
import { isKeyHotkey } from 'is-hotkey';
import { useEditor } from '../../components/editor';
import { DownloadToasts } from './DownloadToasts';
import { asksIntoThread, threadRootOf } from './intoThread';
import { NoticeToasts } from './NoticeToasts';
import { RoomInputPlaceholder } from './RoomInputPlaceholder';
import { RoomTimeline, RoomTimelineHandle } from './RoomTimeline';
import { TimelineLiveHandoff } from './timeline/handoff';
import { MessageViewerProvider } from './message/MessageViewerRenderer';
import {
  RoomTimelineCrashed,
  RoomTimelineHandoff,
  RoomTimelinePlaceholder,
} from './RoomTimelineHandoff';
import { RoomViewTyping } from './RoomViewTyping';
import { RoomTombstone } from './RoomTombstone';
import { RoomInput } from './RoomInput';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { focusComposer } from './side-search/sideSearch';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { ThreadRootHeader } from './ThreadRootHeader';
import { RoomViewFollowing, RoomViewFollowingPlaceholder } from './RoomViewFollowing';
import { Page } from '../../components/page';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { editableActiveElement, overlayOpen, sheetOpen } from '../../utils/dom';
import { pageCovered } from '../../utils/pageCover';
import { mobileOrTablet, onTouchWebKit } from '../../utils/user-agent';
import { escapeTaken as escapeUsed } from '../../utils/escapeTaken';
import { shownHeight } from '../../styles/shownHeight';
import { useSetting, useTimeZone } from '../../state/preferences';
import { useToday } from '../../hooks/useToday';
import { PerfProfiler } from '../../perf/PerfProbe';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { carriedPositionIn } from '../../state/updateCarry';
import { useAccount, useRetainStream } from '../../../backend/hooks';
import { EventItem, Focus, RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useRooms } from '../../hooks/useRooms';
import { roomIdForAlias } from '../../state/rooms';
import { showRoom } from '../../state/leftRoom';
import { RoomVisit } from './timelineRows';
import { CallEndedNotice } from '../call/CallEndedNotice';
import { CallChatHeader } from './CallChatHeader';

const FN_KEYS_REGEX = /^F\d+$/;
const shouldFocusMessageField = (evt: KeyboardEvent): boolean => {
  const { code } = evt;
  if (evt.metaKey || evt.altKey || evt.ctrlKey) {
    return false;
  }

  // do not focus on F keys
  if (FN_KEYS_REGEX.test(code)) return false;

  // do not focus on numlock/scroll lock
  if (
    code.startsWith('OS') ||
    code.startsWith('Meta') ||
    code.startsWith('Shift') ||
    code.startsWith('Alt') ||
    code.startsWith('Control') ||
    code.startsWith('Arrow') ||
    code.startsWith('Page') ||
    code.startsWith('End') ||
    code.startsWith('Home') ||
    code === 'Tab' ||
    code === 'Space' ||
    code === 'Enter' ||
    // It opens the menu of what has the focus.
    code === 'ContextMenu' ||
    code === 'NumLock' ||
    code === 'ScrollLock'
  ) {
    return false;
  }

  return true;
};

const LIVE: Focus = { t: 'live' };

/** The chat of a call by where it stands: see `callChat`. */
const CHAT = {
  beside: { width: toRem(456), flex: '0 0 auto' },
  // Half of the height, and more for what is written in it.
  below: {
    width: '100%',
    flex: '1 1 auto',
    minHeight: 0,
    maxHeight: '100%',
    paddingBottom: 0,
    // With less height than even that needs, the line that is written stays in sight, and the call
    // stays clear of the rest.
    justifyContent: 'flex-end',
    overflow: 'var(--chat-overflow, visible)',
  },
  instead: { width: '100%', flex: '0 0 auto' },
} satisfies Record<string, CSSProperties>;
/**
 * A call above its chat has the other half, and gives way to what is written before the messages
 * do, down to what `useCallRoom.ts` says it needs.
 */
const ABOVE_CHAT: CSSProperties = {
  width: '100%',
  flex: 'var(--call-flex, 0 1000000 50%)',
  minHeight: 'var(--call-least, 0px)',
  overflow: 'hidden',
  paddingBottom: 0,
};

export function RoomView({
  room,
  details,
  direct,
  eventId,
  callChat,
  callPanel,
  callAlone,
  callAbove,
  header,
}: {
  room: RoomSummary;
  details?: RoomDetails;
  direct: boolean;
  eventId?: string;
  /**
   * Shown as the chat of the room's call, which has the room's header: beside
   * the call, below it, or in its place.
   */
  callChat?: keyof typeof CHAT;
  callPanel?: ReactNode;
  /** The call is the room's only view: no chat is shown beside or instead of it. */
  callAlone?: boolean;
  /** The call stands above its chat. */
  callAbove?: boolean;
  /**
   * The room's header, where the view carries it: beside a call's chat. The
   * room otherwise has it above, across the view and the column beside it.
   */
  header?: ReactNode;
}) {
  const roomInputRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<RoomTimelineHandle>(null);
  const handleOutboxCardsChanged = useCallback(() => {
    timelineRef.current?.restoreAfterResize();
  }, []);
  const roomViewRef = useRef<HTMLDivElement>(null);
  // The upload board caps its height at a share of the timeline's (see
  // `UploadBoard.css`). Publish that height as a CSS variable on the room view
  // so the board, a floating overlay under the composer, reads it straight
  // from CSS, with no React round-trip per resize.
  const timelineAreaRef = useRef<HTMLDivElement>(null);
  useElementSizeObserver(
    useCallback(() => timelineAreaRef.current, []),
    useCallback((_width: number, height: number) => {
      roomViewRef.current?.style.setProperty('--room-timeline-height', `${height}px`);
    }, [])
  );

  const hideActivity = !useSetting('activity')[0];
  const [showHidden] = useSetting('showHiddenEvents');
  // The timeline's date lines say "Today" and "Yesterday": drawn again at midnight.
  useToday(useTimeZone());

  // Keep history ready for menus that freeze their shortcuts as soon as they open.
  const account = useAccount();
  useRetainStream('recentEmoji', {}, account);

  const { roomId } = room;
  const editor = useEditor(roomId);
  // Hide the read-receipt bar while the mobile inline emoji board is up (it
  // sits below the board there and would flash into view as the board resizes).
  const [inlineEmojiOpen, setInlineEmojiOpen] = useState(false);

  const permissions = useOwnPermissions(details);
  const canMessage = permissions.event('m.room.message');
  const hasMessageBox = !room.tombstoned && (!details || canMessage);

  const { key: locationKey, pathname: path, state: opening } = useLocation();
  // The timeline shows the newest messages, or the surroundings of an event
  // that the newest messages do not reach back to.
  const { navigateRoom } = useRoomNavigate();
  // A thread takes the place of the room's timeline while the address names
  // one, with a composer that writes into it.
  const threadRootId = useSelectedThread();
  const { openThread, clearThread } = useRoomThreadNavigation();
  const [jump, setJump] = useState<{
    roomId: string;
    eventId?: string;
    threadRootId?: string;
    targetId?: string;
    liveHandoff?: TimelineLiveHandoff;
  }>(() => ({
    roomId,
    eventId,
    threadRootId,
    // After an update's reload, the room opens where the user was reading.
    targetId: eventId || threadRootId ? undefined : carriedPositionIn(account, roomId),
  }));
  const sameRoute =
    jump.roomId === roomId && jump.eventId === eventId && jump.threadRootId === threadRootId;
  if (!sameRoute) {
    setJump({ roomId, eventId, threadRootId });
    if (jump.roomId !== roomId) setInlineEmojiOpen(false);
  }
  const aroundEventId = sameRoute ? jump.targetId : undefined;
  const liveHandoff = sameRoute ? jump.liveHandoff : undefined;
  const focus = useMemo<Focus>(() => {
    if (threadRootId) return { t: 'thread', rootId: threadRootId };
    return aroundEventId ? { t: 'event', eventId: aroundEventId } : LIVE;
  }, [threadRootId, aroundEventId]);
  // An edit belongs to the timeline it was picked from. Sidebar navigation
  // changes this scope too, without going through a room-view callback.
  const editScope = JSON.stringify([roomId, focus, eventId]);
  const [edit, setEdit] = useState<{
    scope: string;
    item?: EventItem;
    showHidden?: boolean;
    /** It was left open and opened again without the user's asking. */
    byItself?: boolean;
  }>({
    scope: editScope,
  });
  const editItem = edit.scope === editScope ? edit.item : undefined;
  if (edit.scope !== editScope) setEdit({ scope: editScope });
  const setEditItem = useCallback(
    (item?: EventItem, byItself?: boolean) =>
      setEdit({ scope: editScope, item, showHidden, byItself }),
    [editScope, showHidden]
  );
  // On a phone or tablet the message box edits this item. The rows have their own.
  const refreshEditItem = useCallback((item: EventItem) => {
    if (!mobileOrTablet()) return;
    setEdit((now) => (now.item?.id === item.id && now.item !== item ? { ...now, item } : now));
  }, []);
  const [editWaitsIn, setEditWaitsIn] = useState<string>();
  const continueEdit = useCallback(() => timelineRef.current?.continueEdit(), []);
  // On a phone or tablet the edit is in the message box. A key of an attached
  // keyboard is a message of its own there: the edit waits again.
  const setEditAside = useCallback(() => {
    if (!mobileOrTablet()) return;
    setEdit((now) => (now.item && now.byItself ? { scope: now.scope } : now));
  }, []);
  // Letters were put into the box, and it does not have the focus yet: a space
  // goes on with them.
  const begunRef = useRef(false);
  const handleJump = useCallback(
    (targetId?: string, follow?: TimelineLiveHandoff) => {
      // What a thread does not hold is shown in the room.
      if (threadRootId) {
        // The message of the address itself takes its place in the history: Back
        // would lead here again, and on into the room once more.
        if (targetId) {
          navigateRoom(roomId, targetId, targetId === eventId ? { replace: true } : undefined);
        } else if (eventId) {
          navigateRoom(roomId, undefined, { replace: true, flushSync: true }, threadRootId);
        }
        return;
      }
      setJump({ roomId, eventId, threadRootId, targetId, liveHandoff: follow });
      // An explicit Jump to Latest clears the event address. A timeline
      // that reaches the live end by scrolling keeps the link that opened it.
      // Flush the explicit navigation so the address and focus change together.
      if (!targetId && eventId && !follow)
        navigateRoom(roomId, undefined, { replace: true, flushSync: true });
    },
    [threadRootId, eventId, navigateRoom, roomId]
  );
  const handleSent = useCallback(
    (targetThreadId?: string) => {
      if (targetThreadId && targetThreadId !== threadRootId) {
        openThread(targetThreadId);
      } else if (!threadRootId && (aroundEventId || eventId)) {
        handleJump(undefined);
      } else {
        // Sent to what is shown, scrolled up or opened at the "New Messages"
        // line: the view goes to the newest messages, where it is.
        timelineRef.current?.showSent();
      }
    },
    [threadRootId, aroundEventId, eventId, openThread, handleJump]
  );
  // The opening in which the user writes: they stay with their words, as a thread has a box of its own.
  const writtenForRef = useRef<string>(undefined);
  // Once for each opening: a thread that starts later leaves the view where it is.
  const readForRef = useRef<string>(undefined);
  const handleLinkedRead = useCallback(
    (item: EventItem) => {
      if ([readForRef.current, writtenForRef.current].includes(locationKey)) return;
      readForRef.current = locationKey;
      const root = threadRootOf(item);
      if (!root) return;
      // Before the room is painted, but not while it is still being drawn.
      queueMicrotask(() => {
        // Another room was chosen meanwhile, though this one is still on the screen.
        if (readForRef.current !== locationKey || writtenForRef.current === locationKey) return;
        if (roomViewRef.current?.inert) return;
        navigateRoom(roomId, item.eventId ?? undefined, { replace: true }, root);
      });
    },
    [locationKey, navigateRoom, roomId]
  );
  const goesIntoThread = !!eventId && !threadRootId && asksIntoThread(opening);
  // Whoever writes before the message is read stays.
  useEffect(() => {
    const element = roomViewRef.current;
    if (!goesIntoThread || !element) return undefined;
    const onInput = (evt: Event) => {
      if (roomInputRef.current?.contains(evt.target as Node)) writtenForRef.current = locationKey;
    };
    element.addEventListener('beforeinput', onInput);
    return () => element.removeEventListener('beforeinput', onInput);
  }, [goesIntoThread, locationKey]);
  // Back from a thread is the room at the message the thread starts at, in
  // place of the thread in the history, as in v1.9.3.
  const handleCloseThread = useCallback(() => {
    if (threadRootId) navigateRoom(roomId, threadRootId, { replace: true });
    else clearThread();
  }, [threadRootId, navigateRoom, roomId, clearThread]);
  // The button that leads back goes with the thread: one writes on in the room.
  const shownThread = useRef({ roomId, threadRootId });
  useLayoutEffect(() => {
    const left = shownThread.current;
    shownThread.current = { roomId, threadRootId };
    if (left.roomId !== roomId || !left.threadRootId || threadRootId) return;
    // The message box would bring up the on-screen keyboard.
    if (document.activeElement === document.body && !mobileOrTablet()) focusComposer();
  }, [roomId, threadRootId]);

  const timelineKey = JSON.stringify([roomId, threadRootId, aroundEventId, showHidden]);
  const shownTimeline = useMemo(() => ({ roomId, focus, showHidden }), [roomId, focus, showHidden]);
  // One visit of the room: its "New Messages" line holds while the room
  // stays open, through threads, jumps and showing hidden events.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const visit = useMemo<RoomVisit>(() => ({}), [account, roomId]);
  const markAsRead = useMarkAsRead();
  const readViewRef = useRef<{ painted: boolean; markOnPaint: boolean }>(undefined);
  const showsChat = !callPanel;
  useLayoutEffect(() => {
    if (!showsChat) return undefined;
    readViewRef.current = { painted: false, markOnPaint: false };
    return () => {
      readViewRef.current = undefined;
    };
  }, [roomId, showsChat]);

  const handleFirstPaint = useCallback(() => {
    const view = readViewRef.current;
    if (!view) return;
    view.painted = true;
    if (view.markOnPaint) {
      view.markOnPaint = false;
      const acted = { line: visit.divider, offer: visit.offer };
      markAsRead(roomId).then((failed) => failed.length === 0 && visit.dismiss?.(acted));
    }
  }, [markAsRead, roomId, visit]);
  const handleTimelineClosed = useCallback(() => {
    if (readViewRef.current) readViewRef.current.painted = false;
  }, []);

  useLayoutEffect(() => {
    if (!showsChat) return undefined;
    // An Escape pressed while something is open above the timeline (a
    // dialog, a menu, a sheet, the image viewer) belongs to that, whether it
    // closes it or not: it does not read the room, now or once painted.
    // What is open is noted before any handler closes it.
    let escapeTaken = false;
    const onKeyDownFirst = (evt: KeyboardEvent) => {
      if (isKeyHotkey('escape', evt)) escapeTaken = overlayOpen();
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      const view = readViewRef.current;
      // So does one the editor with the focus used, closing its
      // suggestions, ending an edit or dropping a reply.
      if (view && isKeyHotkey('escape', evt) && !escapeTaken && !escapeUsed(evt)) {
        if (view.painted) {
          // The line and offer there are now go once the read is through, not
          // one placed meanwhile for a message that came in the background.
          const acted = { line: visit.divider, offer: visit.offer };
          markAsRead(roomId).then((failed) => failed.length === 0 && visit.dismiss?.(acted));
        } else view.markOnPaint = true;
      }
      if (!roomInputRef.current || editableActiveElement() || pageCovered()) return;
      const portalContainer = document.getElementById('portalContainer');
      if (portalContainer && portalContainer.children.length > 0) return;
      if (sheetOpen()) return;
      // A paste into an already focused editor belongs there. Page-level
      // paste only redirects to the editor once its timeline has appeared.
      if (
        shouldFocusMessageField(evt) ||
        (begunRef.current && isKeyHotkey('space', evt)) ||
        (view?.painted && isKeyHotkey('mod+v', evt))
      ) {
        begunRef.current = false;
        flushSync(setEditAside);
        ReactEditor.focus(editor);
        // The box takes the focus a moment later where its words have just
        // changed, and WebKit on an iPad now and then loses the key that moved it.
        const late = document.activeElement !== ReactEditor.toDOMNode(editor, editor);
        if (evt.key.length === 1 && !evt.ctrlKey && !evt.metaKey && (late || onTouchWebKit())) {
          evt.preventDefault();
          if (!editor.selection) Transforms.select(editor, Editor.end(editor, []));
          editor.insertText(evt.key);
          // No `beforeinput` tells of these letters.
          writtenForRef.current = locationKey;
        }
      }
    };
    window.addEventListener('keydown', onKeyDownFirst, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDownFirst, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [editor, locationKey, markAsRead, roomId, setEditAside, showsChat, visit]);

  // While another room is chosen and not drawn yet, this one takes nothing.
  const rooms = useRooms();
  useLayoutEffect(() => {
    const element = roomViewRef.current;
    if (!showsChat || !element || !account) return undefined;
    return showRoom({
      account,
      roomId,
      locationKey,
      path,
      element,
      isNamedBy: (idOrAlias) => idOrAlias === roomId || roomIdForAlias(rooms, idOrAlias) === roomId,
      type: (text) => {
        if (!roomInputRef.current) return false;
        writtenForRef.current = locationKey;
        setEditAside();
        Transforms.select(editor, Editor.end(editor, []));
        text.split('\n').forEach((line, index) => {
          if (index > 0) editor.insertBreak();
          if (line) editor.insertText(line);
        });
        // It would open the phone's keyboard.
        begunRef.current = mobileOrTablet();
        if (begunRef.current) return false;
        ReactEditor.focus(editor);
        return true;
      },
    });
  }, [setEditAside, showsChat, account, roomId, locationKey, path, rooms, editor]);

  // A call with no chat shown is all there is of the room: Escape reads it
  // at once (there is no timeline to wait for), as in v1.9.3, unless
  // something open over it takes the Escape. Keys pressed in the call's own
  // frame stay there.
  const callReads = !showsChat && !!callAlone;
  useLayoutEffect(() => {
    if (!callReads) return undefined;
    let escapeTaken = false;
    const onKeyDownFirst = (evt: KeyboardEvent) => {
      if (isKeyHotkey('escape', evt)) escapeTaken = overlayOpen();
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (isKeyHotkey('escape', evt) && !escapeTaken && !escapeUsed(evt)) markAsRead(roomId);
    };
    window.addEventListener('keydown', onKeyDownFirst, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDownFirst, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [callReads, markAsRead, roomId]);

  return (
    <Page ref={roomViewRef} style={callAbove ? ABOVE_CHAT : callChat && CHAT[callChat]}>
      {callChat ? <CallChatHeader room={callChat === 'instead' ? room : undefined} /> : header}
      {callPanel ?? (
        <>
          {!callChat && <CallEndedNotice key={roomId} roomId={roomId} />}
          {/* The upload board is sized relative to the timeline, below the thread header. */}
          {threadRootId && (
            <ThreadRootHeader
              roomName={room.name || room.canonicalAlias || roomId}
              onBack={handleCloseThread}
            />
          )}
          <Box
            ref={timelineAreaRef}
            grow="Yes"
            direction="Column"
            // So much of the messages stays while the call above gives way.
            // What floats over them does not reach the call when they are low.
            style={
              callChat === 'below'
                ? { minHeight: 0, flexBasis: toRem(75), overflow: 'hidden' }
                : { minHeight: 0 }
            }
          >
            <RoomTimelineHandoff stays={!!liveHandoff}>
              {(hold, ready) =>
                details ? (
                  <PanelErrorBoundary
                    label="Timeline"
                    resetKeys={[roomId, threadRootId]}
                    fallbackContainer={RoomTimelineCrashed}
                  >
                    <MessageViewerProvider key={timelineKey} timeline={shownTimeline}>
                      <PerfProfiler id="RoomTimeline">
                        <RoomTimeline
                          ref={timelineRef}
                          room={room}
                          details={details}
                          permissions={permissions}
                          direct={direct}
                          focus={focus}
                          showHidden={showHidden}
                          visit={visit}
                          eventId={liveHandoff ? undefined : eventId}
                          onJump={handleJump}
                          onLinkedRead={goesIntoThread ? handleLinkedRead : undefined}
                          liveHandoff={liveHandoff}
                          onOpenThread={openThread}
                          roomInputRef={roomInputRef}
                          editor={editor}
                          editId={edit.showHidden === showHidden ? editItem?.id : undefined}
                          onEdit={setEditItem}
                          onEditedItem={refreshEditItem}
                          onEditWaits={setEditWaitsIn}
                          onHold={hold}
                          onReady={ready}
                          onPainted={handleFirstPaint}
                          onClosed={handleTimelineClosed}
                        />
                      </PerfProfiler>
                    </MessageViewerProvider>
                  </PanelErrorBoundary>
                ) : (
                  <RoomTimelinePlaceholder />
                )
              }
            </RoomTimelineHandoff>
            <PanelErrorBoundary label="Typing indicator" variant="inline">
              <RoomViewTyping key={roomId} roomId={roomId} />
            </PanelErrorBoundary>
          </Box>
          <Box shrink="No" direction="Column" data-testid="room-composer">
            <div style={{ padding: `0 ${config.space.S400}` }}>
              {!hasMessageBox && (
                <>
                  <DownloadToasts alone />
                  <NoticeToasts key={roomId} alone />
                </>
              )}
              {room.tombstoned && (
                <RoomTombstone key={roomId} roomId={roomId} replacementRoomId={room.successor} />
              )}
              {/* Start the room's draft before permissions arrive. If posting is denied,
                  unmounting its editor saves the draft. */}
              {hasMessageBox && (
                <PanelErrorBoundary label="Message composer" variant="inline" resetKeys={[roomId]}>
                  <RoomInput
                    key={roomId}
                    editor={editor}
                    fileDropContainerRef={roomViewRef}
                    roomId={roomId}
                    roomName={room.name}
                    direct={direct}
                    canSend={canMessage}
                    editItem={editItem}
                    showHidden={showHidden}
                    editShowHidden={edit.showHidden}
                    editFocus={focus}
                    editScope={editScope}
                    sendFocus={threadRootId ? focus : undefined}
                    onEdit={setEditItem}
                    editWaitsIn={editWaitsIn}
                    onContinueEdit={continueEdit}
                    onSent={handleSent}
                    onOutboxCardsChanged={handleOutboxCardsChanged}
                    onInlineEmojiOpenChange={setInlineEmojiOpen}
                    maxHeight={callChat === 'below' ? shownHeight(30) : undefined}
                    ref={roomInputRef}
                  />
                </PanelErrorBoundary>
              )}
              {!room.tombstoned && !hasMessageBox && (
                <RoomInputPlaceholder
                  style={{ padding: config.space.S200 }}
                  alignItems="Center"
                  justifyContent="Center"
                >
                  <Text align="Center">You do not have permission to post in this room</Text>
                </RoomInputPlaceholder>
              )}
            </div>
            {/* Tall enough for the bar an attached keyboard brings on an iPad
                (utils/pageStaysPut.ts): it lies below the message field, not on it. */}
            <div
              style={
                inlineEmojiOpen
                  ? { display: 'none' }
                  : { minHeight: 'calc(var(--bar-cover, 0px) - var(--safe-area-bottom, 0px))' }
              }
            >
              {hideActivity ? (
                <RoomViewFollowingPlaceholder />
              ) : (
                <PanelErrorBoundary label="Read receipts" variant="inline">
                  <RoomViewFollowing key={roomId} roomId={roomId} focus={focus} />
                </PanelErrorBoundary>
              )}
            </div>
          </Box>
        </>
      )}
    </Page>
  );
}
