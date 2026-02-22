import { useCallback, useEffect, useState } from 'react';
import {
  MatrixEvent,
  NotificationCountType,
  Room,
  RoomEvent,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk';
import { getThreadLatestTs, getThreadPreview, getThreadTitle } from '../utils/threadPreview';

export type RoomThreadListItem = {
  roomId: string;
  threadRootId: string;
  title: string;
  preview: string;
  latestTs: number;
  unread: number;
  thread: Thread;
};

export const useRoomThreads = (room: Room | undefined): [RoomThreadListItem[], boolean] => {
  const [, setVersion] = useState(0);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    if (!room) return undefined;

    let disposed = false;
    let fetchInFlight = false;

    const ensureThreadsLoaded = async () => {
      if (fetchInFlight) return;
      fetchInFlight = true;
      setLoading(true);
      try {
        await room.createThreadsTimelineSets();
        await room.fetchRoomThreads();
      } catch {
        // ignore for now
      } finally {
        fetchInFlight = false;
        if (!disposed) {
          setLoading(false);
          refresh();
        }
      }
    };

    ensureThreadsLoaded().catch(() => {
      // ignore for now
    });

    const handleTimeline = (_event: MatrixEvent, eventRoom?: Room) => {
      if (!eventRoom || eventRoom.roomId !== room.roomId) return;
      if (room.getThreads().length === 0) {
        ensureThreadsLoaded().catch(() => {
          // ignore for now
        });
      }
      refresh();
    };

    const handleTimelineRefresh = (eventRoom: Room) => {
      if (eventRoom.roomId !== room.roomId) return;
      if (room.getThreads().length === 0) {
        ensureThreadsLoaded().catch(() => {
          // ignore for now
        });
      }
      refresh();
    };

    const handleUnread = (_unread?: unknown, threadId?: string) => {
      if (!threadId) return;
      refresh();
    };
    const handleThreadUpdate = () => {
      refresh();
    };

    room.on(RoomEvent.Timeline, handleTimeline);
    room.on(RoomEvent.TimelineRefresh, handleTimelineRefresh);
    room.on(RoomEvent.UnreadNotifications, handleUnread);
    room.on(ThreadEvent.New, handleThreadUpdate);
    room.on(ThreadEvent.Update, handleThreadUpdate);
    room.on(ThreadEvent.NewReply, handleThreadUpdate);
    room.on(ThreadEvent.Delete, handleThreadUpdate);

    return () => {
      disposed = true;
      room.removeListener(RoomEvent.Timeline, handleTimeline);
      room.removeListener(RoomEvent.TimelineRefresh, handleTimelineRefresh);
      room.removeListener(RoomEvent.UnreadNotifications, handleUnread);
      room.removeListener(ThreadEvent.New, handleThreadUpdate);
      room.removeListener(ThreadEvent.Update, handleThreadUpdate);
      room.removeListener(ThreadEvent.NewReply, handleThreadUpdate);
      room.removeListener(ThreadEvent.Delete, handleThreadUpdate);
    };
  }, [room, refresh]);

  const threads = room
    ? room
        .getThreads()
        .map<RoomThreadListItem>((thread) => ({
          roomId: room.roomId,
          threadRootId: thread.id,
          title: getThreadTitle(thread),
          preview: getThreadPreview(thread),
          latestTs: getThreadLatestTs(thread),
          unread: room.getThreadUnreadNotificationCount(thread.id, NotificationCountType.Total),
          thread,
        }))
        .sort((a, b) => b.latestTs - a.latestTs)
    : [];

  return [threads, loading];
};
