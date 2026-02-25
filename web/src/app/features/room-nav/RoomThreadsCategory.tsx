import React, { MouseEventHandler, useMemo } from 'react';
import { Room } from 'matrix-js-sdk';
import { Box, Spinner, Text } from 'folds';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { useRoomThreads } from '../../hooks/useRoomThreads';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { ThreadNavItem } from './ThreadNavItem';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { mxcUrlToHttp } from '../../utils/matrix';
import { getMemberAvatarMxc } from '../../utils/room';

type RoomThreadsCategoryProps = {
  room: Room | undefined;
  selectedThreadId?: string;
  categoryId: string;
  closed: boolean;
  onCategoryClick: MouseEventHandler<HTMLButtonElement>;
  onThreadClick: (threadRootId: string) => void;
};

export function RoomThreadsCategory({
  room,
  selectedThreadId,
  categoryId,
  closed,
  onCategoryClick,
  onThreadClick,
}: RoomThreadsCategoryProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [threads, loading] = useRoomThreads(room);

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
      const latestReply = item.thread.lastReply() ?? item.thread.replyToEvent ?? undefined;
      const latestSenderId = latestReply?.getSender();
      const latestSenderAvatarMxc =
        latestSenderId && room ? getMemberAvatarMxc(room, latestSenderId) : undefined;
      const latestSenderAvatarSrc =
        latestSenderAvatarMxc && latestSenderId
          ? mxcUrlToHttp(mx, latestSenderAvatarMxc, useAuthentication, 24, 24, 'crop') ?? undefined
          : undefined;

      return (
        <ThreadNavItem
          key={item.threadRootId}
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
  }, [closed, loading, onThreadClick, selectedThreadId, threads, mx, room, useAuthentication]);

  if (!room) return null;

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
