import { useMemo } from 'react';
import { useAccount, useStreamItems, useStreamStatus } from '../../backend/hooks';
import { getThreadPreview, getThreadTitle } from '../utils/threadPreview';
import { threadUnread } from '../state/rooms';

export type RoomThreadListItem = {
  roomId: string;
  threadRootId: string;
  title: string;
  preview: string;
  latestTs: number;
  latestSenderId: string;
  /** As the room's row shows the room: see `threadUnread`. */
  unread?: { total: number; highlight: number };
};

/**
 * The threads of a room, the latest activity first, and whether the list is
 * still loading.
 */
export const useRoomThreads = (roomId: string): [RoomThreadListItem[], boolean] => {
  const account = useAccount();
  const threads = useStreamItems('threads', { roomId }, account);
  const status = useStreamStatus('threads', { roomId }, account);

  const items = useMemo(
    () =>
      threads
        .map<RoomThreadListItem>((thread) => ({
          roomId,
          threadRootId: thread.rootId,
          title: getThreadTitle(thread),
          preview: getThreadPreview(thread),
          latestTs: thread.ts,
          latestSenderId: thread.latest.sender,
          unread: threadUnread(thread.unread),
        }))
        .sort((a, b) => b.latestTs - a.latestTs),
    [threads, roomId]
  );

  return [items, status === 'loading'];
};
