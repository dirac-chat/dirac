import React, { useCallback } from 'react';
import { Box, Icon, Icons, Spinner, Text, config } from 'folds';
import { useAtomValue } from 'jotai';
import { useParams } from 'react-router-dom';
import { isKeyHotkey } from 'is-hotkey';
import { RoomView } from './RoomView';
import { useKeyDown } from '../../hooks/useKeyDown';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { Page, PageHeader } from '../../components/page';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useRoomSummary } from '../../hooks/useRooms';
import { useRoomDetails } from '../../hooks/useRoomDetails';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { mDirectAtom } from '../../state/mDirectList';
import { RoomSummary } from '../../../backend/protocol.gen';
import { BackRouteHandler } from '../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { JoinBeforeNavigate } from '../join-before-navigate';
import { useSearchParamsViaServers } from '../../hooks/router/useSearchParamsViaServers';

/** Shown in place of a room that cannot be shown: its name and why. */
function RoomNotice({ title, children }: { title: string; children: React.ReactNode }) {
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
            {title}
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
        {children}
      </Box>
    </Page>
  );
}

function JoinedRoom({ room, eventId }: { room: RoomSummary; eventId?: string }) {
  const { roomId } = room;
  const details = useRoomDetails(roomId);
  const direct = useAtomValue(mDirectAtom).has(roomId);
  const markAsRead = useMarkAsRead();

  useKeyDown(
    window,
    useCallback(
      (evt) => {
        if (isKeyHotkey('escape', evt)) markAsRead(roomId);
      },
      [markAsRead, roomId]
    )
  );

  if (!details) {
    return (
      <RoomNotice title={room.name}>
        <Spinner variant="Secondary" size="400" />
      </RoomNotice>
    );
  }

  return (
    <Box grow="Yes">
      <RoomView room={room} details={details} direct={direct} eventId={eventId} />
    </Box>
  );
}

/** The room the address of the page names. */
export function Room() {
  const { roomIdOrAlias, eventId } = useParams();
  const viaServers = useSearchParamsViaServers();
  const roomId = useSelectedRoom();
  const room = useRoomSummary(roomId ?? '');

  if (!room || room.membership !== 'joined') {
    // A room the account is not in: its public summary, and a way in.
    if (!roomIdOrAlias) return null;
    return (
      <JoinBeforeNavigate
        roomIdOrAlias={roomId ?? roomIdOrAlias}
        eventId={eventId}
        viaServers={viaServers}
      />
    );
  }

  return (
    <PanelErrorBoundary label="Room" resetKeys={[roomId]}>
      <JoinedRoom key={roomId} room={room} eventId={eventId} />
    </PanelErrorBoundary>
  );
}
