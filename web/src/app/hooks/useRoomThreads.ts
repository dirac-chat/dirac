import { useCallback, useEffect, useState } from 'react';
import {
  MatrixEventEvent,
  MatrixEvent,
  NotificationCountType,
  RelationType,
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
    // Set once the initial thread fetch has completed without throwing. After
    // that fetchRoomThreads() is a no-op in the SDK, so re-running the load on
    // every timeline event only toggled `loading` and forced a re-render.
    let threadsLoaded = false;
    // Set when the fetch rejected; suppresses per-timeline-event retries until a
    // TimelineRefresh (or a room change, which re-runs this effect) resets it.
    let loadFailed = false;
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
        threadsLoaded = true;
        room.getThreads().forEach(ensureThreadPreviewDecrypted);
      } catch {
        loadFailed = true;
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

    // Only events that can change the thread list (thread replies/roots,
    // edits of those, redactions) need a re-render; ordinary messages in a
    // thread-less room must not re-render the list per message.
    const canAffectThreads = (event: MatrixEvent): boolean =>
      event.threadRootId !== undefined ||
      event.isThreadRoot ||
      event.isRelation(RelationType.Thread) ||
      event.isRelation(RelationType.Replace) ||
      event.isRedaction() ||
      event.isRedacted();

    const handleTimeline = (event: MatrixEvent, eventRoom?: Room) => {
      if (!eventRoom || eventRoom.roomId !== room.roomId) return;
      if (!threadsLoaded && !loadFailed) {
        ensureThreadsLoaded().catch(() => {
          // ignore for now
        });
      }
      if (event.threadRootId) {
        ensureThreadPreviewDecrypted(room.getThread(event.threadRootId));
      }
      if (canAffectThreads(event)) refresh();
    };

    const handleTimelineRefresh = (eventRoom: Room) => {
      if (eventRoom.roomId !== room.roomId) return;
      loadFailed = false;
      if (!threadsLoaded) {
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
