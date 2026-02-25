import { useCallback, useEffect, useState } from 'react';
import {
  MatrixEventEvent,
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
    const decryptListeners = new Map<
      string,
      {
        mEvent: MatrixEvent;
        listener: () => void;
      }
    >();

    const ensureEventPreviewDecrypted = (mEvent?: MatrixEvent | null) => {
      if (!mEvent) return;
      const eventId = mEvent.getId();
      if (!eventId) return;
      if (mEvent.getType() !== 'm.room.encrypted' && !mEvent.isDecryptionFailure()) return;
      if (!decryptListeners.has(eventId)) {
        const handleDecrypted = () => {
          mEvent.removeListener(MatrixEventEvent.Decrypted, handleDecrypted);
          decryptListeners.delete(eventId);
          if (!disposed) refresh();
        };
        decryptListeners.set(eventId, { mEvent, listener: handleDecrypted });
        mEvent.on(MatrixEventEvent.Decrypted, handleDecrypted);
      }
      room.client
        .decryptEventIfNeeded(mEvent)
        .then(() => {
          if (!disposed) refresh();
        })
        .catch(() => {
          // ignore decryption failures for previews
        });
    };

    const ensureThreadPreviewDecrypted = (thread?: Thread | null) => {
      if (!thread) return;
      ensureEventPreviewDecrypted(thread.rootEvent);
      ensureEventPreviewDecrypted(thread.lastReply() ?? thread.replyToEvent);
    };

    const ensureThreadsLoaded = async () => {
      if (fetchInFlight) return;
      fetchInFlight = true;
      setLoading(true);
      try {
        await room.createThreadsTimelineSets();
        await room.fetchRoomThreads();
        room.getThreads().forEach(ensureThreadPreviewDecrypted);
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

    const handleTimeline = (event: MatrixEvent, eventRoom?: Room) => {
      if (!eventRoom || eventRoom.roomId !== room.roomId) return;
      if (room.getThreads().length === 0) {
        ensureThreadsLoaded().catch(() => {
          // ignore for now
        });
      }
      if (event.threadRootId) {
        ensureThreadPreviewDecrypted(room.getThread(event.threadRootId));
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
    const handleThreadUpdate = (thread: Thread) => {
      ensureThreadPreviewDecrypted(thread);
      refresh();
    };
    const handleThreadNewReply = (thread: Thread, event: MatrixEvent) => {
      ensureThreadPreviewDecrypted(thread);
      ensureEventPreviewDecrypted(event);
      refresh();
    };

    room.on(RoomEvent.Timeline, handleTimeline);
    room.on(RoomEvent.TimelineRefresh, handleTimelineRefresh);
    room.on(RoomEvent.UnreadNotifications, handleUnread);
    room.on(ThreadEvent.New, handleThreadUpdate);
    room.on(ThreadEvent.Update, handleThreadUpdate);
    room.on(ThreadEvent.NewReply, handleThreadNewReply);
    room.on(ThreadEvent.Delete, handleThreadUpdate);

    return () => {
      disposed = true;
      decryptListeners.forEach(({ mEvent, listener }) => {
        mEvent.removeListener(MatrixEventEvent.Decrypted, listener);
      });
      decryptListeners.clear();
      room.removeListener(RoomEvent.Timeline, handleTimeline);
      room.removeListener(RoomEvent.TimelineRefresh, handleTimelineRefresh);
      room.removeListener(RoomEvent.UnreadNotifications, handleUnread);
      room.removeListener(ThreadEvent.New, handleThreadUpdate);
      room.removeListener(ThreadEvent.Update, handleThreadUpdate);
      room.removeListener(ThreadEvent.NewReply, handleThreadNewReply);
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
