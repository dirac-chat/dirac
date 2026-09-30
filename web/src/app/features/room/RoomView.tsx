import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, config } from 'folds';
import { EventType, Room, RoomEvent, RoomEventHandlerMap, ThreadEvent } from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import { isKeyHotkey } from 'is-hotkey';
import { useStateEvent } from '../../hooks/useStateEvent';
import { StateEvent } from '../../../types/matrix/room';
import { usePowerLevelsContext } from '../../hooks/usePowerLevels';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useEditor } from '../../components/editor';
import { RoomInputPlaceholder } from './RoomInputPlaceholder';
import { RoomTimeline } from './RoomTimeline';
import { RoomViewTyping } from './RoomViewTyping';
import { RoomTombstone } from './RoomTombstone';
import { RoomInput } from './RoomInput';
import { RoomViewFollowing, RoomViewFollowingPlaceholder } from './RoomViewFollowing';
import { Page } from '../../components/page';
import { RoomViewHeader } from './RoomViewHeader';
import { ThreadRootHeader } from './ThreadRootHeader';
import { useKeyDown } from '../../hooks/useKeyDown';
import { editableActiveElement } from '../../utils/dom';
import { settingsAtom } from '../../state/settings';
import { useSetting } from '../../state/hooks/settings';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useRoomThreadNavigation } from '../../hooks/router/useRoomThreadNavigation';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { PerfProfiler } from '../../perf/PerfProbe';
import { useElementSizeObserver } from '../../hooks/useElementSizeObserver';
import { PanelErrorBoundary } from '../../components/error-boundary';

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
    code === 'NumLock' ||
    code === 'ScrollLock'
  ) {
    return false;
  }

  return true;
};

export function RoomView({
  room,
  eventId,
  callView,
}: {
  room: Room;
  eventId?: string;
  callView?: boolean;
}) {
  const roomInputRef = useRef<HTMLDivElement>(null);
  const roomViewRef = useRef<HTMLDivElement>(null);
  // The upload board caps its height at a share of the timeline's (see
  // `UploadBoard.css`). Publish that height as a CSS variable on the room view
  // so the board — a floating overlay under the composer — reads it straight
  // from CSS, with no React round-trip per resize.
  const timelineAreaRef = useRef<HTMLDivElement>(null);
  useElementSizeObserver(
    useCallback(() => timelineAreaRef.current, []),
    useCallback((_width: number, height: number) => {
      roomViewRef.current?.style.setProperty('--room-timeline-height', `${height}px`);
    }, [])
  );

  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  const { roomId } = room;
  const editor = useEditor();
  const [editId, setEditId] = useState<string>();
  // Hide the read-receipt bar while the mobile inline emoji board is up (it
  // sits below the board there and would flash into view as the board resizes).
  const [inlineEmojiOpen, setInlineEmojiOpen] = useState(false);

  const mx = useMatrixClient();

  const tombstoneEvent = useStateEvent(room, StateEvent.RoomTombstone);
  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const canMessage = permissions.event(EventType.RoomMessage, mx.getSafeUserId());
  const selectedThreadId = useSelectedThread();
  const selectedThread = selectedThreadId ? room.getThread(selectedThreadId) : null;
  const threadMode = !!selectedThread;
  const { openThread, clearThread } = useRoomThreadNavigation();
  const { navigateRoom } = useRoomNavigate();
  const [, setThreadRefreshTick] = useState(0);

  const handleThreadBack = useCallback(() => {
    if (!selectedThread) {
      clearThread();
      return;
    }
    navigateRoom(room.roomId, selectedThread.id, { replace: true });
  }, [selectedThread, clearThread, navigateRoom, room.roomId]);

  useEffect(() => {
    if (!selectedThreadId || selectedThread) return undefined;

    let disposed = false;
    let retries = 0;
    const refresh = () => setThreadRefreshTick((v) => v + 1);
    const maxRetries = 8;

    const tryResolve = () => {
      const rootEvent = room.findEventById(selectedThreadId);
      if (!room.getThread(selectedThreadId) && rootEvent) {
        room.createThread(selectedThreadId, rootEvent, [], false);
        refresh();
        return;
      }

      room
        .createThreadsTimelineSets()
        .then(() => room.fetchRoomThreads())
        .catch(() => {
          // ignore
        })
        .finally(() => {
          if (disposed) return;
          if (room.getThread(selectedThreadId)) {
            refresh();
          }
        });
    };

    const handleThreadUpdate = () => {
      if (room.getThread(selectedThreadId)) {
        refresh();
      }
    };

    const handleTimeline = () => {
      if (room.getThread(selectedThreadId)) {
        refresh();
      }
    };

    tryResolve();
    const pollTimer = window.setInterval(() => {
      if (disposed) return;
      if (room.getThread(selectedThreadId)) {
        refresh();
        window.clearInterval(pollTimer);
        return;
      }
      retries += 1;
      if (retries > maxRetries) {
        window.clearInterval(pollTimer);
        return;
      }
      tryResolve();
    }, 1250);

    room.on(ThreadEvent.New, handleThreadUpdate);
    room.on(ThreadEvent.Update, handleThreadUpdate);
    room.on(ThreadEvent.NewReply, handleThreadUpdate);
    room.on(ThreadEvent.Delete, handleThreadUpdate);
    room.on(RoomEvent.Timeline, handleTimeline);

    return () => {
      disposed = true;
      window.clearInterval(pollTimer);
      room.removeListener(ThreadEvent.New, handleThreadUpdate);
      room.removeListener(ThreadEvent.Update, handleThreadUpdate);
      room.removeListener(ThreadEvent.NewReply, handleThreadUpdate);
      room.removeListener(ThreadEvent.Delete, handleThreadUpdate);
      room.removeListener(RoomEvent.Timeline, handleTimeline);
    };
  }, [room, selectedThread, selectedThreadId]);

  // Keep an in-progress edit attached across the local echo -> real event swap.
  // Editing a message right after sending is the common case: while the edit UI
  // is open the just-sent message can resolve its pending id to the real one,
  // re-keying the timeline row. Without remapping, `editId` would point at the
  // dead pending id and the edit silently closes (desktop remount / mobile
  // findEventById miss). Use the functional setter so we never need `editId` in
  // deps and avoid stale closures.
  useEffect(() => {
    const handleLocalEchoUpdated: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (
      mEvent,
      eventRoom,
      oldEventId
    ) => {
      if (eventRoom?.roomId !== room.roomId || !oldEventId) return;
      const newEventId = mEvent.getId();
      if (!newEventId || newEventId === oldEventId) return;
      setEditId((current) => (current === oldEventId ? newEventId : current));
    };

    room.on(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    return () => {
      room.removeListener(RoomEvent.LocalEchoUpdated, handleLocalEchoUpdated);
    };
  }, [room]);

  useKeyDown(
    window,
    useCallback(
      (evt) => {
        if (editableActiveElement()) return;
        const portalContainer = document.getElementById('portalContainer');
        if (portalContainer && portalContainer.children.length > 0) {
          return;
        }
        if (shouldFocusMessageField(evt) || isKeyHotkey('mod+v', evt)) {
          ReactEditor.focus(editor);
        }
      },
      [editor]
    )
  );

  return (
    <Page ref={roomViewRef}>
      <PanelErrorBoundary label="Room header" variant="inline">
        <RoomViewHeader callView={callView} />
      </PanelErrorBoundary>
      {threadMode && selectedThread && (
        <PanelErrorBoundary label="Thread header" variant="inline">
          <ThreadRootHeader thread={selectedThread} onBack={handleThreadBack} />
        </PanelErrorBoundary>
      )}
      <Box ref={timelineAreaRef} grow="Yes" direction="Column" style={{ minHeight: 0 }}>
        <PanelErrorBoundary label="Timeline" resetKeys={[roomId, selectedThread?.id]}>
          <PerfProfiler id="RoomTimeline">
            <RoomTimeline
              key={`${roomId}:${selectedThread?.id ?? 'main'}`}
              room={room}
              eventId={eventId}
              thread={selectedThread}
              roomInputRef={roomInputRef}
              editor={editor}
              editId={editId}
              setEditId={setEditId}
            />
          </PerfProfiler>
        </PanelErrorBoundary>
        <PanelErrorBoundary label="Typing indicator" variant="inline">
          <RoomViewTyping room={room} />
        </PanelErrorBoundary>
      </Box>
      <Box shrink="No" direction="Column">
        <div style={{ padding: `0 ${config.space.S400}` }}>
          {tombstoneEvent ? (
            <RoomTombstone
              roomId={roomId}
              body={tombstoneEvent.getContent().body}
              replacementRoomId={tombstoneEvent.getContent().replacement_room}
            />
          ) : (
            <>
              {canMessage && (
                <PanelErrorBoundary
                  label="Message composer"
                  variant="inline"
                  resetKeys={[roomId, selectedThread?.id]}
                >
                  <RoomInput
                    room={room}
                    editor={editor}
                    roomId={roomId}
                    threadRootId={selectedThread?.id}
                    onThreadSent={openThread}
                    fileDropContainerRef={roomViewRef}
                    editId={editId}
                    setEditId={setEditId}
                    onInlineEmojiOpenChange={setInlineEmojiOpen}
                    ref={roomInputRef}
                  />
                </PanelErrorBoundary>
              )}
              {!canMessage && (
                <RoomInputPlaceholder
                  style={{ padding: config.space.S200 }}
                  alignItems="Center"
                  justifyContent="Center"
                >
                  <Text align="Center">You do not have permission to post in this room</Text>
                </RoomInputPlaceholder>
              )}
            </>
          )}
        </div>
        <div style={inlineEmojiOpen ? { display: 'none' } : undefined}>
          {hideActivity ? (
            <RoomViewFollowingPlaceholder />
          ) : (
            <PanelErrorBoundary label="Read receipts" variant="inline">
              <RoomViewFollowing room={room} thread={selectedThread} />
            </PanelErrorBoundary>
          )}
        </div>
      </Box>
    </Page>
  );
}
