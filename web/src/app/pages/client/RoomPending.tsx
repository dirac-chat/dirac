import React from 'react';
import { Box, Icon, Icons, Text, config } from 'folds';
import { Page, PageHeader } from '../../components/page';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useRoomSummary } from '../../hooks/useRooms';
import { BackRouteHandler } from '../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';

function RoomPendingView({ roomId }: { roomId: string }) {
  const room = useRoomSummary(roomId);
  const screenSize = useScreenSizeContext();

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
          {screenSize === ScreenSize.Mobile && (
            <BackRouteHandler>
              {(onBack) => (
                <Box as="button" type="button" onClick={onBack} aria-label="Back">
                  <Icon src={Icons.ArrowLeft} />
                </Box>
              )}
            </BackRouteHandler>
          )}
          <Text size="H4" truncate data-testid="room-title">
            {room?.name ?? roomId}
          </Text>
        </Box>
      </PageHeader>
      <Box
        grow="Yes"
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        gap="200"
        style={{ padding: config.space.S400 }}
      >
        <Icon size="600" src={Icons.Message} />
        <Text align="Center">
          {room
            ? 'The conversation view is not available in this build yet.'
            : 'You are not in this room.'}
        </Text>
      </Box>
    </Page>
  );
}

/**
 * Stands in for the room view, which has not moved to the backend yet. It
 * shows which room is open, so the lists around it can be used and tested.
 */
export function RoomPending() {
  const roomId = useSelectedRoom();
  if (!roomId) return null;
  return <RoomPendingView key={roomId} roomId={roomId} />;
}
