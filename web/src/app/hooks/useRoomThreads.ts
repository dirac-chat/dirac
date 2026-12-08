import { useMemo } from 'react';
import { useAccount, useStreamItems, useStreamStatus } from '../../backend/hooks';
import { getThreadPreview, getThreadTitle } from '../utils/threadPreview';
import { threadUnread } from '../state/rooms';
import { useIgnoredUsersKnown } from './useIgnoredUsers';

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

  // Nothing is listed before the users the account ignores are known.
  const [ignoredUsers, ignoredKnown] = useIgnoredUsersKnown();

  const items = useMemo(() => {
    if (!ignoredKnown) return [];
    const ignored = new Set(ignoredUsers);
    return threads
      .flatMap((thread) => {
        // Nothing of a user the account ignores, as v1.9.3 never had their
        // messages: no thread they started, and for one they answered last,
        // the message it starts at.
        if (thread.root && ignored.has(thread.root.sender)) return [];
        if (!ignored.has(thread.latest.sender)) return [thread];
        return thread.root ? [{ ...thread, latest: thread.root, ts: thread.root.ts }] : [];
      })
      .map<RoomThreadListItem>((thread) => ({
        roomId,
        threadRootId: thread.rootId,
        title: getThreadTitle(thread),
        preview: getThreadPreview(thread),
        latestTs: thread.ts,
        latestSenderId: thread.latest.sender,
        unread: threadUnread(thread.unread),
      }))
      .sort((a, b) => b.latestTs - a.latestTs);
  }, [threads, roomId, ignoredUsers, ignoredKnown]);

  return [items, status === 'loading' || !ignoredKnown];
};
