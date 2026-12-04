import React, { MouseEventHandler, useMemo } from 'react';
import { Box, Spinner, Text } from 'folds';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { useRoomThreads } from '../../hooks/useRoomThreads';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { ThreadNavItem } from './ThreadNavItem';
import { useMediaUrl } from '../../hooks/useMediaClient';
import { useMembersOf } from '../../hooks/useMembers';

type RoomThreadsCategoryProps = {
  roomId: string | undefined;
  selectedThreadId?: string;
  categoryId: string;
  closed: boolean;
  onCategoryClick: MouseEventHandler<HTMLButtonElement>;
  onThreadClick: (threadRootId: string) => void;
};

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
          latestSenderAvatarSrc={latestSenderAvatarSrc}
          onClick={() => onThreadClick(item.threadRootId)}
        />
      );
    });
  }, [closed, loading, onThreadClick, selectedThreadId, threads, mediaUrl, memberOf]);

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
      </Box>
    </NavCategory>
  );
}

/** The threads of the selected room, under the room list; nothing without a room. */
export function RoomThreadsCategory({ roomId, ...props }: RoomThreadsCategoryProps) {
  if (!roomId) return null;
  return <RoomThreads roomId={roomId} {...props} />;
}
