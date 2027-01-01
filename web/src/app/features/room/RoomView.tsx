import React, {
  CSSProperties,
  ReactNode,
  RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Text, config, toRem } from 'folds';
import { ReactEditor } from 'slate-react';
import { useAccount, useRetainStream } from '../../../backend/hooks';
import type { RoomDetails, RoomSummary } from '../../../backend/protocol.gen';
import { useEditor } from '../../components/editor';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { Page } from '../../components/page';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { useMadeFor } from '../../hooks/useMadeFor';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { useOwnPermissions } from '../../hooks/useRoomDetails';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSteady } from '../../hooks/useSteady';
import { useToday } from '../../hooks/useToday';
import { PerfProfiler } from '../../perf/PerfProbe';
import { useSetting, useTimeZone } from '../../state/preferences';
import { shownHeight } from '../../styles/shownHeight';
import { mobileOrTablet } from '../../utils/user-agent';
import { CallEndedNotice } from '../call/CallEndedNotice';
import { CallChatHeader } from './CallChatHeader';
import { DownloadToasts } from './DownloadToasts';
import { NoticeToasts } from './NoticeToasts';
import { RoomInput } from './RoomInput';
import { RoomInputPlaceholder } from './RoomInputPlaceholder';
import { RoomTimeline, RoomTimelineHandle } from './RoomTimeline';
import {
  RoomTimelineCrashed,
  RoomTimelineHandoff,
  RoomTimelinePlaceholder,
} from './RoomTimelineHandoff';
import { RoomTombstone } from './RoomTombstone';
import { RoomViewFollowing, RoomViewFollowingPlaceholder } from './RoomViewFollowing';
import { RoomViewTyping } from './RoomViewTyping';
import { ThreadRootHeader } from './ThreadRootHeader';
import { MessageViewerProvider } from './message/MessageViewerRenderer';
import { roomTitle } from './room-header/RoomNames';
import type { RoomVisit } from './timelineRows';
import { useEscapeReads } from './view/useEscapeReads';
import { useLinkedThread } from './view/useLinkedThread';
import { useOnScreen } from './view/useOnScreen';
import { useReading } from './view/useReading';
import { useRoomEdit } from './view/useRoomEdit';
import { useShownPart } from './view/useShownPart';
import { useTyping } from './view/useTyping';
import * as css from './RoomView.css';

/** Where the chat of a call stands: beside the call, below it, or in its place. */
export type CallChatPlace = 'beside' | 'below' | 'instead';

const CHAT_PLACES: Record<CallChatPlace, CSSProperties> = {
  beside: { flex: 'none', width: toRem(456) },
  // Half of what it shares with the call, and more as one writes more.
  below: {
    flex: '1 1 auto',
    width: '100%',
    minHeight: 0,
    maxHeight: '100%',
    paddingBottom: 0,
    // With less height than even that needs, the line that is written stays in sight, and the call
    // stays clear of the rest.
    justifyContent: 'flex-end',
    overflow: 'var(--chat-overflow, visible)',
  },
  instead: { flex: 'none', width: '100%' },
};
/**
 * What is left of the messages of a chat below its call while that gives way. What floats over them
 * does not reach the call when they are low.
 */
const LEAST_MESSAGES: CSSProperties = { flexBasis: toRem(75), minHeight: 0, overflow: 'hidden' };
/**
 * A call above its chat has the other half, and gives way to what is written before the messages
 * do, down to what `useCallRoom.ts` says it needs.
 */
const CALL_ABOVE: CSSProperties = {
  flex: 'var(--call-flex, 0 1000000 50%)',
  width: '100%',
  minHeight: 'var(--call-least, 0px)',
  overflow: 'hidden',
  paddingBottom: 0,
};

type RoomViewProps = {
  room: RoomSummary;
  /** Comes after the room, which is known from the list of rooms. */
  details?: RoomDetails;
  direct: boolean;
  /** The message that the address names. */
  eventId?: string;
  /** This is the chat of the room's call. */
  callChat?: CallChatPlace;
  /** The call, in place of everything below the header. */
  callPanel?: ReactNode;
  /** The call is all there is of the room: no chat is open with it. */
  callAlone?: boolean;
  /** The call stands above its chat. */
  callAbove?: boolean;
  /** The room's header, where it does not stand above the view. */
  header?: ReactNode;
};

/** An Escape reads the room of a call that has no chat open, which would do it. */
function EscapeReadsRoom({ roomId }: { roomId: string }) {
  const markAsRead = useMarkAsRead();
  useEscapeReads(() => {
    markAsRead(roomId);
  });
  return null;
}

/** Says on the view itself how high its messages are: the files over the message box go by it. */
const useMessagesHeight = (
  viewRef: RefObject<HTMLElement | null>,
  messagesRef: RefObject<HTMLElement | null>
) =>
  useElementSizeObserver(
    useCallback(() => messagesRef.current, [messagesRef]),
    useCallback(
      (_: number, height: number) =>
        viewRef.current?.style.setProperty('--room-timeline-height', `${height}px`),
      [viewRef]
    )
  );

/** The messages of a room or of a thread in it, with what one writes them in. */
function RoomMessages({
  room,
  details,
  direct,
  eventId,
  callChat,
  header,
}: Omit<RoomViewProps, 'callPanel' | 'callAlone' | 'callAbove'>) {
  const { roomId } = room;
  const account = useAccount();
  const [showHidden] = useSetting('showHiddenEvents');
  const [activity] = useSetting('activity');
  const threadId = useSelectedThread();
  const permissions = useOwnPermissions(details);
  const editor = useEditor(roomId);
  const { navigateRoom } = useRoomNavigate();
  const threads = useRoomThreadNavigation();
  // The days are named anew at midnight.
  useToday(useTimeZone());

  const viewRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<RoomTimelineHandle>(null);
  useMessagesHeight(viewRef, messagesRef);

  /** What names the room: what belongs to it starts over with another one. */
  const roomKey = JSON.stringify([account, roomId]);
  const [visit] = useMadeFor<RoomVisit>(roomKey, () => ({}));
  const shown = useShownPart({ account, roomId, eventId, threadId, showHidden });
  const { focus } = shown;
  const name = roomTitle(room);

  const editScope = JSON.stringify([roomKey, focus, eventId]);
  const { edit, editId, isUnasked, pick, renew, putOff } = useRoomEdit(editScope, showHidden);
  /** The draft in which an edit was left open. */
  const [editWaitsIn, setEditWaitsIn] = useState<string>();

  const reading = useReading({ room: roomKey, roomId, visit, viewRef });
  const onLinkedRead = useLinkedThread({
    editor,
    viewRef,
    eventId,
    threadId,
    unaskedEditId: isUnasked ? editId : undefined,
  });
  const type = useTyping({
    room: roomKey,
    editor,
    viewRef,
    boxRef,
    arePainted: reading.arePainted,
    isEditUnasked: isUnasked,
    putOff,
  });
  useOnScreen(account, roomId, viewRef, type);

  const openThread = useSteady((rootId: string) => threads.openThread(rootId));

  const leaveThread = () => {
    // In its place in the history.
    if (threadId) navigateRoom(roomId, threadId, { replace: true });
  };
  const lastSeen = useRef({ roomKey, threadId });
  useLayoutEffect(() => {
    const last = lastSeen.current;
    lastSeen.current = { roomKey, threadId };
    const isThreadLeft = last.roomKey === roomKey && last.threadId && !threadId;
    // On a phone the box would open the keyboard.
    if (!isThreadLeft || !boxRef.current || viewRef.current?.inert || mobileOrTablet()) return;
    // What had the focus in the thread is gone with it.
    const { activeElement } = document;
    if (!activeElement || activeElement === document.body) ReactEditor.focus(editor);
  }, [threadId, roomKey, editor]);

  const onSent = (into?: string) => {
    if (into && into !== threadId) {
      threads.openThread(into);
      return;
    }
    if (shown.isAtOlder) shown.jump();
    else timelineRef.current?.showSent();
  };

  // A board of emoji in the keyboard's place stands at the lower edge of the window.
  const [isBoardOpen, setIsBoardOpen] = useMadeFor(roomKey, () => false);
  const onBoardOpenChange = useCallback(
    (open: boolean) => setIsBoardOpen(() => open),
    [setIsBoardOpen]
  );

  const mayWrite = permissions.event('m.room.message');
  /** What stands where nothing can be written. Until that is known the box is there. */
  let closed: ReactNode;
  if (room.tombstoned) {
    // With what came of joining the next room, which is of this one alone.
    closed = <RoomTombstone key={roomKey} roomId={roomId} replacementRoomId={room.successor} />;
  } else if (details && !mayWrite) {
    closed = (
      <RoomInputPlaceholder
        alignItems="Center"
        justifyContent="Center"
        style={{ padding: config.space.S200 }}
      >
        <Text align="Center">You do not have permission to post in this room</Text>
      </RoomInputPlaceholder>
    );
  }

  return (
    <Page ref={viewRef} style={callChat && CHAT_PLACES[callChat]}>
      {callChat ? <CallChatHeader room={callChat === 'instead' ? room : undefined} /> : header}
      {!callChat && <CallEndedNotice roomId={roomId} />}
      {threadId && <ThreadRootHeader roomName={name} onBack={leaveThread} />}
      <div
        ref={messagesRef}
        className={css.Messages}
        style={callChat === 'below' ? LEAST_MESSAGES : undefined}
      >
        <RoomTimelineHandoff stays={shown.handoff !== undefined}>
          {(hold, ready) => (
            <PanelErrorBoundary
              label="Timeline"
              resetKeys={[roomKey, threadId]}
              fallbackContainer={RoomTimelineCrashed}
            >
              {details ? (
                <MessageViewerProvider
                  key={JSON.stringify([account, shown.timeline])}
                  timeline={shown.timeline}
                >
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
                      eventId={shown.soughtId}
                      onJump={shown.jump}
                      onLinkedRead={onLinkedRead}
                      liveHandoff={shown.handoff}
                      onOpenThread={openThread}
                      roomInputRef={boxRef}
                      editor={editor}
                      editId={editId}
                      onEdit={pick}
                      onEditedItem={renew}
                      onEditWaits={setEditWaitsIn}
                      onHold={hold}
                      onReady={ready}
                      onPainted={reading.onPainted}
                      onClosed={reading.onClosed}
                    />
                  </PerfProfiler>
                </MessageViewerProvider>
              ) : (
                <RoomTimelinePlaceholder />
              )}
            </PanelErrorBoundary>
          )}
        </RoomTimelineHandoff>
        <PanelErrorBoundary label="Typing indicator" variant="inline">
          <RoomViewTyping roomId={roomId} />
        </PanelErrorBoundary>
      </div>
      <div className={css.Composer} data-testid="room-composer">
        <div className={css.Box}>
          {closed && (
            <>
              <DownloadToasts alone />
              <NoticeToasts alone />
            </>
          )}
          <PanelErrorBoundary label="Message composer" variant="inline" resetKeys={[roomKey]}>
            {closed ?? (
              <RoomInput
                key={roomKey}
                ref={boxRef}
                editor={editor}
                fileDropContainerRef={viewRef}
                roomId={roomId}
                roomName={name}
                direct={direct}
                showHidden={showHidden}
                canSend={mayWrite}
                editItem={edit?.item}
                editFocus={focus}
                editShowHidden={edit?.showHidden}
                editScope={editScope}
                onEdit={pick}
                editWaitsIn={editWaitsIn}
                onContinueEdit={() => timelineRef.current?.continueEdit()}
                sendFocus={threadId ? focus : undefined}
                onSent={onSent}
                onOutboxCardsChanged={() => timelineRef.current?.restoreAfterResize()}
                onInlineEmojiOpenChange={onBoardOpenChange}
                maxHeight={callChat === 'below' ? shownHeight(30) : undefined}
              />
            )}
          </PanelErrorBoundary>
        </div>
        <div className={isBoardOpen ? css.ReadersAway : css.Readers}>
          <PanelErrorBoundary label="Read receipts" variant="inline">
            {activity ? (
              <RoomViewFollowing key={roomKey} roomId={roomId} focus={focus} />
            ) : (
              <RoomViewFollowingPlaceholder />
            )}
          </PanelErrorBoundary>
        </div>
      </div>
    </Page>
  );
}

/** Everything of a room below its header: its messages, or its call. */
export function RoomView({ callPanel, callAlone, callAbove, ...messages }: RoomViewProps) {
  // The menu of a message fixes its quick reactions the moment it opens.
  useRetainStream('recentEmoji', {}, useAccount());

  if (!callPanel) return <RoomMessages {...messages} />;
  return (
    <Page style={callAbove ? CALL_ABOVE : undefined}>
      {messages.header}
      {callAlone && <EscapeReadsRoom roomId={messages.room.roomId} />}
      {callPanel}
    </Page>
  );
}
