import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Spinner, Text, config } from 'folds';
import { EventType, Room, RoomEvent, ThreadEvent } from 'matrix-js-sdk';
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

  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  const { roomId } = room;
  const editor = useEditor();

  const mx = useMatrixClient();

  const tombstoneEvent = useStateEvent(room, StateEvent.RoomTombstone);
  const powerLevels = usePowerLevelsContext();
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const canMessage = permissions.event(EventType.RoomMessage, mx.getSafeUserId());
  const selectedThreadId = useSelectedThread();
  const selectedThread = selectedThreadId ? room.getThread(selectedThreadId) : null;
  const threadMode = !!selectedThread;
  const threadPending = !!selectedThreadId && !selectedThread;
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
      <RoomViewHeader callView={callView} />
      {threadMode && selectedThread && (
        <ThreadRootHeader thread={selectedThread} onBack={handleThreadBack} />
      )}
      <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
        {threadPending ? (
          <Box
            grow="Yes"
            direction="Column"
            alignItems="Center"
            justifyContent="Center"
            gap="300"
            style={{ padding: config.space.S400 }}
          >
            <Spinner size="400" variant="Secondary" />
            <Text size="T300" priority="300">
              Loading thread...
            </Text>
          </Box>
        ) : (
          <RoomTimeline
            key={`${roomId}:${selectedThread?.id ?? 'main'}`}
            room={room}
            eventId={eventId}
            thread={selectedThread}
            roomInputRef={roomInputRef}
            editor={editor}
          />
        )}
        <RoomViewTyping room={room} />
      </Box>
      <Box shrink="No" direction="Column">
        <div style={{ padding: `0 ${config.space.S400}` }}>
          {threadPending ? (
            <RoomInputPlaceholder
              style={{ padding: config.space.S200 }}
              alignItems="Center"
              justifyContent="Center"
            >
              <Text align="Center">Loading thread...</Text>
            </RoomInputPlaceholder>
          ) : tombstoneEvent ? (
            <RoomTombstone
              roomId={roomId}
              body={tombstoneEvent.getContent().body}
              replacementRoomId={tombstoneEvent.getContent().replacement_room}
            />
          ) : (
            <>
              {canMessage && (
                <RoomInput
                  room={room}
                  editor={editor}
                  roomId={roomId}
                  threadRootId={selectedThread?.id}
                  onThreadSent={openThread}
                  fileDropContainerRef={roomViewRef}
                  ref={roomInputRef}
                />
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
        {hideActivity ? (
          <RoomViewFollowingPlaceholder />
        ) : (
          <RoomViewFollowing room={room} thread={selectedThread} />
        )}
      </Box>
    </Page>
  );
}
