import { useCallback, useMemo, useRef, useState } from 'react';
import { withNextFrame } from '../../backend/replica';
import { useAccount, useCommand, useStreamItems, useStreamStatus } from '../../backend/hooks';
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
      .sort(
        (a, b) =>
          b.latestTs - a.latestTs ||
          // Of the same moment, always in the same order.
          (a.threadRootId < b.threadRootId ? -1 : 1)
      );
  }, [threads, roomId, ignoredUsers, ignoredKnown]);

  return [items, status === 'loading' || !ignoredKnown];
};

/** What there is below the last thread listed. */
export type MoreThreads = {
  /** `idle` while there may be more and nothing asks for them. */
  state: 'idle' | 'loading' | 'failed' | 'end';
  /** Lists more: they join the list in their place. */
  load: () => void;
};

/**
 * The threads of a room beyond those listed: the homeserver lists them page by
 * page, and only the first are listed by themselves. `listed` is how many are.
 */
export const useMoreRoomThreads = (roomId: string, listed: number): MoreThreads => {
  const command = useCommand();
  // One object for each time a room is opened. Opened again, its list starts
  // with the first threads, and what an earlier time was told says nothing.
  const [visit, setVisit] = useState({ roomId });
  const [known, setKnown] = useState({ visit, state: 'idle' as MoreThreads['state'], listed });
  if (visit.roomId !== roomId) setVisit({ roomId });
  // More than there were at the failure: the backend asked again by itself.
  const passed = known.state === 'failed' && listed > known.listed;
  const state = known.visit === visit && !passed ? known.state : 'idle';
  const loadingRef = useRef<{ roomId: string }>(undefined);
  const listedRef = useRef(listed);
  listedRef.current = listed;

  const load = useCallback(() => {
    if (loadingRef.current === visit) return;
    loadingRef.current = visit;
    // An answer for another visit, the one before, is not for this one.
    const set = (next: MoreThreads['state']) => {
      if (loadingRef.current !== visit) return;
      if (next !== 'loading') loadingRef.current = undefined;
      setKnown({ visit, state: next, listed: listedRef.current });
    };
    set('loading');
    command('threads.more', { roomId: visit.roomId })
      .then(({ reachedEnd }) => {
        // The threads came before the answer and show with the next frame. Only
        // then does where the list ends say whether more are wanted.
        withNextFrame(() => set(reachedEnd ? 'end' : 'idle'));
      })
      .catch((error) => {
        console.error('[useMoreRoomThreads] Failed to load more threads:', error);
        set('failed');
      });
  }, [command, visit]);

  return { state, load };
};
