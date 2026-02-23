import React, { MouseEventHandler, useMemo } from 'react';
import { Room } from 'matrix-js-sdk';
import { Box, Spinner, Text } from 'folds';
import { NavCategory, NavCategoryHeader } from '../../components/nav';
import { useRoomThreads } from '../../hooks/useRoomThreads';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { ThreadNavItem } from './ThreadNavItem';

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

    return threads.map((item) => (
      <ThreadNavItem
        key={item.threadRootId}
        title={item.title}
        preview={item.preview}
        selected={selectedThreadId === item.threadRootId}
        unread={item.unread}
        onClick={() => onThreadClick(item.threadRootId)}
      />
    ));
  }, [closed, loading, onThreadClick, selectedThreadId, threads]);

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
