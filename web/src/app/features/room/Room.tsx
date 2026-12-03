import React, { useCallback, useState } from 'react';
import { Box, Icon, Icons, Line, Spinner, Text, config } from 'folds';
import { useAtomValue } from 'jotai';
import { useParams } from 'react-router-dom';
import { isKeyHotkey } from 'is-hotkey';
import { RoomView } from './RoomView';
import { MembersDrawer } from './MembersDrawer';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useKeyDown } from '../../hooks/useKeyDown';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { Page, PageHeader } from '../../components/page';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { useCallEmbed } from '../../hooks/useCallEmbed';
import { callChatAtom } from '../../state/callEmbed';
import { isCallRoom } from '../../state/rooms';
import { StateEvent } from '../../../types/matrix/room';
import { CallView } from '../call/CallView';
import { CallChatView } from './CallChatView';
import { RoomViewHeader } from './RoomViewHeader';
import { useMarkAsRead } from '../../hooks/useMarkAsRead';
import { useCheckMembership } from '../../hooks/useCheckMembership';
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
  const permissions = useOwnPermissions(details);
  const direct = useAtomValue(mDirectAtom).has(roomId);
  const markAsRead = useMarkAsRead();
  useCheckMembership(roomId);

  // A call room is its call; another room shows its call while the account
  // is in it here, with the chat beside it or, on a phone, instead of it.
  const callEmbed = useCallEmbed();
  const callView = isCallRoom(room) || callEmbed?.roomId === roomId;
  const chat = useAtomValue(callChatAtom);

  // A wide window has room for the member list beside the room, and keeps
  // it there from room to room. Elsewhere it opens over the room.
  const desktop = useScreenSizeContext() === ScreenSize.Desktop;
  const [membersBeside, setMembersBeside] = useSetting(settingsAtom, 'isPeopleDrawer');
  const [membersOver, setMembersOver] = useState(false);
  const membersOpen = desktop ? membersBeside : membersOver;
  const toggleMembers = () => {
    if (desktop) setMembersBeside(!membersBeside);
    else setMembersOver(!membersOver);
  };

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

  if (callView) {
    return (
      <Box grow="Yes">
        {(desktop || !chat) && (
          <Box grow="Yes" direction="Column">
            <PanelErrorBoundary label="Room header" variant="inline">
              <RoomViewHeader
                room={room}
                direct={direct}
                canInvite={permissions.action('invite')}
                canCall={permissions.stateEvent(StateEvent.GroupCallMemberPrefix)}
                callView
                pinnedEventIds={details.pinnedEventIds}
                canPinEvent={permissions.stateEvent('m.room.pinned_events')}
                membersOpen={membersOpen}
                onMembersToggle={toggleMembers}
              />
            </PanelErrorBoundary>
            <Box grow="Yes">
              <PanelErrorBoundary label="Call">
                <CallView details={details} direct={direct} />
              </PanelErrorBoundary>
            </Box>
          </Box>
        )}
        {chat && (
          <>
            {desktop && <Line variant="Background" direction="Vertical" size="300" />}
            <PanelErrorBoundary label="Call chat">
              <CallChatView room={room} details={details} direct={direct} eventId={eventId} />
            </PanelErrorBoundary>
          </>
        )}
        {desktop && membersBeside && !chat && (
          <>
            <Line variant="Background" direction="Vertical" size="300" />
            <PanelErrorBoundary label="Member list" resetKeys={[roomId]}>
              <MembersDrawer roomId={roomId} onClose={() => setMembersBeside(false)} />
            </PanelErrorBoundary>
          </>
        )}
        {!desktop && (
          <DrawerOrModal
            open={membersOver}
            scope="room-members"
            label="Members"
            mobilePresentation="fullscreen"
            requestClose={() => setMembersOver(false)}
          >
            <MembersDrawer roomId={roomId} onClose={() => setMembersOver(false)} fill />
          </DrawerOrModal>
        )}
      </Box>
    );
  }

  return (
    <Box grow="Yes">
      <RoomView
        room={room}
        details={details}
        direct={direct}
        eventId={eventId}
        membersOpen={membersOpen}
        onMembersToggle={toggleMembers}
      />
      {desktop && membersBeside && (
        <>
          <Line variant="Background" direction="Vertical" size="300" />
          <PanelErrorBoundary label="Member list" resetKeys={[roomId]}>
            <MembersDrawer roomId={roomId} onClose={() => setMembersBeside(false)} />
          </PanelErrorBoundary>
        </>
      )}
      {!desktop && (
        <DrawerOrModal
          open={membersOver}
          scope="room-members"
          label="Members"
          mobilePresentation="fullscreen"
          requestClose={() => setMembersOver(false)}
        >
          <MembersDrawer roomId={roomId} onClose={() => setMembersOver(false)} fill />
        </DrawerOrModal>
      )}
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
