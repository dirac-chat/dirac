import React, { MouseEventHandler, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Chip, Spinner, Text, toRem } from 'folds';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { MoreThreads, useMoreRoomThreads, useRoomThreads } from '../../hooks/useRoomThreads';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { ThreadNavItem } from './ThreadNavItem';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { memberName, useMembersOf } from '../../hooks/useMembers';

type RoomThreadsCategoryProps = {
  roomId: string | undefined;
  selectedThreadId?: string;
  categoryId: string;
  closed: boolean;
  onCategoryClick: MouseEventHandler<HTMLButtonElement>;
  onThreadClick: (threadRootId: string) => void;
};

/** How long a load goes unmentioned: most are over before. */
const LOAD_SHOWS_AFTER = 400;

/**
 * Below the last thread: lists more once it comes into view. A load that
 * failed says so and waits for a click. It keeps one height in every state, so
 * that nothing around it moves.
 */
function MoreThreadsRow({ state, load }: MoreThreads) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    // Still in view after a load: a new observer tells so at once.
    if (!element || state !== 'idle') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) load();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [state, load]);

  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (state !== 'loading') return undefined;
    const timer = setTimeout(() => setSlow(true), LOAD_SHOWS_AFTER);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [state]);

  return (
    <Box
      ref={ref}
      data-more-threads={state}
      style={{ padding: '0 8px', height: toRem(28) }}
      alignItems="Center"
      gap="200"
    >
      {state === 'failed' && (
        <Chip variant="Background" radii="300" onClick={load}>
          <Text size="T200">Could not load more. Try again</Text>
        </Chip>
      )}
      {slow && (
        <>
          <Spinner size="100" variant="Secondary" />
          <Text size="T200" priority="300">
            Loading more threads...
          </Text>
        </>
      )}
    </Box>
  );
}

type RoomThreadsProps = Omit<RoomThreadsCategoryProps, 'roomId'> & { roomId: string };

function RoomThreads({
  roomId,
  selectedThreadId,
  categoryId,
  closed,
  onCategoryClick,
  onThreadClick,
}: RoomThreadsProps) {
  const mediaUrl = useMediaUrl();
  const [threads, loading] = useRoomThreads(roomId);
  const more = useMoreRoomThreads(roomId, threads.length);
  const senders = useMemo(
    () => Array.from(new Set(threads.map((item) => item.latestSenderId))),
    [threads]
  );
  const memberOf = useMembersOf(roomId, senders);

  const content = useMemo(() => {
    if (closed) return null;

    if (loading && threads.length === 0) {
      return (
        <Box style={{ padding: '0 8px' }} alignItems="Center" gap="200">
          <Spinner size="100" variant="Secondary" />
          <Text size="T200" priority="300">
            Loading threads...
          </Text>
        </Box>
      );
    }

    // None of those listed so far shows (all by ignored users, or with every
    // reply deleted): there may be more.
    if (threads.length === 0 && more.state !== 'end') return null;

    if (threads.length === 0) {
      return (
        <Box style={{ padding: '0 8px' }}>
          <Text size="T200" priority="300">
            No threads yet
          </Text>
        </Box>
      );
    }

    return threads.map((item) => {
      const latestSenderId = item.latestSenderId || undefined;
      const latestSenderAvatarSrc = latestSenderId
        ? mediaUrl(memberOf(latestSenderId)?.avatarUrl, 24)
        : undefined;

      return (
        <ThreadNavItem
          key={item.threadRootId}
          threadRootId={item.threadRootId}
          title={item.title}
          preview={item.preview}
          selected={selectedThreadId === item.threadRootId}
          unread={item.unread}
          latestSenderId={latestSenderId}
          latestSenderName={latestSenderId && memberName(memberOf(latestSenderId), latestSenderId)}
          latestSenderAvatarSrc={latestSenderAvatarSrc}
          onClick={() => onThreadClick(item.threadRootId)}
        />
      );
    });
  }, [closed, loading, more.state, onThreadClick, selectedThreadId, threads, mediaUrl, memberOf]);

  return (
    <NavCategory>
      <NavCategoryHeader>
        <RoomNavCategoryButton
          closed={closed}
          data-category-id={categoryId}
          onClick={onCategoryClick}
        >
          Threads in this Room
        </RoomNavCategoryButton>
      </NavCategoryHeader>
      <Box direction="Column" gap="100" style={{ marginTop: '4px' }}>
        {content}
        {!closed && !loading && more.state !== 'end' && (
          <MoreThreadsRow state={more.state} load={more.load} />
        )}
      </Box>
    </NavCategory>
  );
}

/** The threads of the selected room, under the room list; nothing without a room. */
export function RoomThreadsCategory({ roomId, ...props }: RoomThreadsCategoryProps) {
  if (!roomId) return null;
  return <RoomThreads roomId={roomId} {...props} />;
}
