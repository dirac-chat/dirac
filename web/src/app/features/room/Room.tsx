import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Icon, Icons, Line, Spinner, Text, config } from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import { Navigate, useParams } from 'react-router-dom';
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
import { useRooms, useRoomSummary } from '../../hooks/useRooms';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { useCallEmbed } from '../../hooks/useCallEmbed';
import { callChatAtom } from '../../state/callEmbed';
import { aliasOrRoomId, allParents, isCallRoom, roomToParentsOf } from '../../state/rooms';
import { RoomToParents, StateEvent } from '../../../types/matrix/room';
import { CallView } from '../call/CallView';
import {
  NotListedNotice,
  repairsOutsideSpaces,
  unlistedRoomsAtom,
} from '../../components/create-room';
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
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useAccount, useStreamItems, useStreamStatus } from '../../../backend/hooks';
import { getSpacePath } from '../../pages/pathUtils';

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

/**
 * The calls repair of a room created in no space whose form was closed
 * first: no lobby shows it, so the room does.
 */
function OutsideSpaceRepairs({ roomId }: { roomId: string }) {
  const [left, setLeft] = useAtom(unlistedRoomsAtom);
  const here = useMemo(() => repairsOutsideSpaces(left, roomId), [left, roomId]);
  const drop = useCallback(
    (done: string) => setLeft((kept) => kept.filter((failure) => failure.roomId !== done)),
    [setLeft]
  );
  if (here.length === 0) return null;
  return (
    <Box direction="Column" style={{ padding: config.space.S400 }}>
      {here.map((failure) => (
        <NotListedNotice key={failure.roomId} error={failure} onListed={drop} withCalls />
      ))}
    </Box>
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
            <OutsideSpaceRepairs roomId={roomId} />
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
function CanonicalRoom({
  roomId,
  eventId,
  parents,
}: {
  roomId: string;
  eventId?: string;
  parents: RoomToParents;
}) {
  const thread = useSelectedThread();
  const { navigateRoom } = useRoomNavigate(parents);
  useEffect(() => {
    navigateRoom(roomId, eventId, { replace: true }, thread);
  }, [roomId, eventId, thread, navigateRoom]);
  return null;
}

export function Room({ scope }: { scope: 'home' | 'direct' | 'space' }) {
  const { roomIdOrAlias, eventId } = useParams();
  const viaServers = useSearchParamsViaServers();
  const roomId = useSelectedRoom();
  const room = useRoomSummary(roomId ?? '');
  const rooms = useRooms();
  const spaceId = useSpaceIdOptionally();
  const account = useAccount();
  const spaces = useStreamItems('spaces', {}, account);
  const spacesStatus = useStreamStatus('spaces', {}, account);
  const parents = useMemo(() => roomToParentsOf(spaces), [spaces]);
  const [developerTools] = useSetting(settingsAtom, 'developerTools');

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

  const viewSpaceTimeline = developerTools && scope === 'space' && room.roomId === spaceId;
  if (room.isSpace && !viewSpaceTimeline) {
    return <Navigate to={getSpacePath(aliasOrRoomId(rooms, room.roomId))} replace />;
  }
  // A restored address can arrive before the first space snapshot.
  if (spacesStatus === 'loading') return null;
  const inSection =
    (scope === 'home' && !room.isDirect && !parents.has(room.roomId)) ||
    (scope === 'direct' && room.isDirect) ||
    (scope === 'space' &&
      (viewSpaceTimeline || (spaceId && allParents(parents, room.roomId).has(spaceId))));
  if (!inSection) return <CanonicalRoom roomId={room.roomId} eventId={eventId} parents={parents} />;

  return (
    <PanelErrorBoundary label="Room" resetKeys={[roomId]}>
      <JoinedRoom key={roomId} room={room} eventId={eventId} />
    </PanelErrorBoundary>
  );
}
