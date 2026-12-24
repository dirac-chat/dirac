import React, { useLayoutEffect, useRef } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Spinner, Text, toRem } from 'folds';
import { useAtomValue } from 'jotai';
import { RoomCard } from '../../components/room-card';
import { RoomTopicViewer } from '../../components/room-topic-viewer';
import { Page, PageHeader } from '../../components/page';
import { RoomSummaryLoader } from '../../components/RoomSummaryLoader';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRooms } from '../../hooks/useRooms';
import { useAccount } from '../../../backend/hooks';
import { isCreatedRoomAwaited } from '../../state/createdRooms';
import { isSpaceRoom } from '../../state/rooms';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../state/mobileNav';

type JoinBeforeNavigateProps = { roomIdOrAlias: string; eventId?: string; viaServers?: string[] };
export function JoinBeforeNavigate({
  roomIdOrAlias,
  eventId,
  viaServers,
}: JoinBeforeNavigateProps) {
  const account = useAccount();
  const rooms = useRooms();
  const allRooms = useAtomValue(allRoomsAtom);
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const screenSize = useScreenSizeContext();
  const setMobileNavOpen = useSetMobileNavOpen();

  // The page takes the place of a room that was just left, and of its message
  // box: its title gets the focus that went with them. Never Join, which a
  // key pressed for the room would press.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (document.activeElement === document.body) titleRef.current?.focus();
  }, []);

  // The account made this room and is in it: it opens as soon as the sync
  // brings it, and there is nothing to join.
  const awaited = isCreatedRoomAwaited(account, roomIdOrAlias);

  const handleView = (roomId: string) => {
    if (isSpaceRoom(rooms.get(roomId))) {
      navigateSpace(roomId);
      return;
    }
    navigateRoom(roomId, eventId);
  };

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" gap="200">
          <Box shrink="No">
            {screenSize === ScreenSize.Mobile && (
              <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
                <Icon src={Icons.ArrowLeft} />
              </IconButton>
            )}
          </Box>
          <Box grow="Yes" justifyContent="Center" alignItems="Center" gap="200">
            {!awaited && (
              <Text
                ref={titleRef}
                as="h1"
                size="H3"
                truncate
                tabIndex={-1}
                style={{ outline: 'none' }}
              >
                {roomIdOrAlias}
              </Text>
            )}
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover" size="0">
          <Box style={{ height: '100%' }} grow="Yes" alignItems="Center" justifyContent="Center">
            {awaited ? (
              <Spinner data-testid="created-room-awaited" size="600" variant="Secondary" />
            ) : (
              <RoomSummaryLoader roomIdOrAlias={roomIdOrAlias} viaServers={viaServers}>
                {(summary) => (
                  <RoomCard
                    style={{ maxWidth: toRem(364), width: '100%' }}
                    roomIdOrAlias={roomIdOrAlias}
                    allRooms={allRooms}
                    avatarUrl={summary?.avatar_url}
                    name={summary?.name}
                    topic={summary?.topic}
                    memberCount={summary?.num_joined_members}
                    roomType={summary?.room_type}
                    viaServers={viaServers}
                    renderTopicViewer={(name, topic, requestClose) => (
                      <RoomTopicViewer name={name} topic={topic} requestClose={requestClose} />
                    )}
                    onView={handleView}
                  />
                )}
              </RoomSummaryLoader>
            )}
          </Box>
        </Scroll>
      </Box>
    </Page>
  );
}
