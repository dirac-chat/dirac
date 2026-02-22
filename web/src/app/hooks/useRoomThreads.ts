import { useCallback, useEffect, useState } from 'react';
import { NotificationCountType, Room, RoomEvent, Thread } from 'matrix-js-sdk';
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
    setLoading(true);
    room
      .fetchRoomThreads()
      .catch(() => {
        // ignore for now
      })
      .finally(() => {
        if (!disposed) {
          setLoading(false);
          refresh();
        }
      });

    const handleTimeline = (...args: any[]) => {
      const eventRoom: Room | undefined = args[1];
      if (!eventRoom || eventRoom.roomId !== room.roomId) return;
      refresh();
    };

    const handleTimelineRefresh = (eventRoom: Room) => {
      if (eventRoom.roomId !== room.roomId) return;
      refresh();
    };

    const handleUnread = (_unread?: any, threadId?: string) => {
      if (!threadId) return;
      refresh();
    };

    room.on(RoomEvent.Timeline, handleTimeline);
    room.on(RoomEvent.TimelineRefresh, handleTimelineRefresh);
    room.on(RoomEvent.UnreadNotifications, handleUnread);

    return () => {
      disposed = true;
      room.removeListener(RoomEvent.Timeline, handleTimeline);
      room.removeListener(RoomEvent.TimelineRefresh, handleTimelineRefresh);
      room.removeListener(RoomEvent.UnreadNotifications, handleUnread);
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
