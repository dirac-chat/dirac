import React, {
  ComponentProps,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import { Box, Line, Spinner } from 'folds';
import classNames from 'classnames';
import { useAtom, useAtomValue } from 'jotai';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { CallChatPlace, RoomView } from './RoomView';
import { RoomViewHeader } from './RoomViewHeader';
import { HeaderOverThread, LowRoom } from './ThreadRootHeader.css';
import { MembersDrawer } from './MembersDrawer';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useSetting } from '../../state/preferences';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { PutRight } from '../../components/PutRight';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { useRooms, useRoomSummary } from '../../hooks/useRooms';
import { putRightState } from '../../state/accountSwitch';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { NoticePlaceContext } from '../../hooks/useNotice';
import { noticePlace } from '../../state/notices';
import { useCallEmbed } from '../../hooks/useCallEmbed';
import { callChatAtom, callFootAtom } from '../../state/callEmbed';
import { aliasOrRoomId, allParents, isCallRoom, roomToParentsOf } from '../../state/rooms';
import { RoomToParents, StateEvent } from '../../../types/matrix/room';
import { calls } from '../call/build/element';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { LeftOversOfRoom } from '../create';
import { useCheckMembership } from '../../hooks/useCheckMembership';
import { mDirectAtom } from '../../state/mDirectList';
import { RoomSummary } from '../../../backend/protocol.gen';
import { useCallAboveChat } from '../../hooks/useCallAboveChat';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { JoinBeforeNavigate } from '../join-before-navigate';
import { useSearchParamsViaServers } from '../../hooks/router/useSearchParamsViaServers';
import { useSpaceIdOptionally } from '../../hooks/useSpaceRooms';
import { useSelectedThread } from '../../hooks/router/useSelectedThread';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomScale } from '../../hooks/useRoomScale';
import { useAccount, useSignIn, useStreamItems, useStreamStatus } from '../../../backend/hooks';
import { getSpacePath } from '../../pages/pathUtils';
import { useClosePersonCard } from '../../state/personCard';
import {
  RoomWidthContext,
  sideSearchFits,
  useSideSearch,
  withoutSideSearch,
} from './side-search/sideSearch';
import type { SearchColumn as SearchColumnComponent } from './side-search/SearchColumn';
import { BesideColumn, UnderBeside, useBeside, useUnreadMentions } from './beside';
import { useCallRoom } from './useCallRoom';
import { LazyPartBoundary, lazyPart } from '../../components/lazy-part';

const SearchColumn = lazyPart<ComponentProps<typeof SearchColumnComponent>>(() =>
  import('./side-search/SearchColumn').then((module) => module.SearchColumn)
);

/** The width of what the ref is put on, as it is now: 0 before it is there. */
const useMeasuredWidth = () => {
  const [width, setWidth] = useState(0);
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element) return undefined;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
};

/** Lower than this a room with a call above its chat leaves out their headers. */
const LOW_ROOM = 450;

/**
 * Whether what the ref is put on is lower than that inside. A bar that comes because the call's
 * buttons are out of sight does not count: they would be back without the headers, and it would go.
 */
const useLowRoom = (scale: number) => {
  const [low, setLow] = useState(false);
  const foot = useAtomValue(callFootAtom);
  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return undefined;
      const observer = new ResizeObserver(([{ contentRect }]) =>
        setLow(contentRect.height + foot < LOW_ROOM * scale)
      );
      observer.observe(element);
      return () => observer.disconnect();
    },
    [scale, foot]
  );
  return [ref, low] as const;
};

function JoinedRoomView({ room, eventId }: { room: RoomSummary; eventId?: string }) {
  const { roomId } = room;
  const details = useRoomDetails(roomId);
  const permissions = useOwnPermissions(details);
  const direct = useAtomValue(mDirectAtom).has(roomId);
  useCheckMembership(roomId);
  const closePersonCard = useClosePersonCard();
  useLayoutEffect(() => closePersonCard, [roomId, closePersonCard]);

  // A call room is its call; another room shows its call while the account
  // is in it here, with the chat beside or below it or, on a phone, instead of it.
  const callEmbed = useCallEmbed();
  const callView = isCallRoom(room) || callEmbed?.roomId === roomId;
  const [chatOpen, setChatOpen] = useAtom(callChatAtom);
  const chat = callView && chatOpen;

  // A wide window has room for the member list beside the room, and keeps
  // it there from room to room. Elsewhere it opens over the room.
  const screenSize = useScreenSizeContext();
  const desktop = screenSize === ScreenSize.Desktop;
  // Where the window is too narrow for both side by side, the call stands
  // above its chat; only a small window shows the chat in its place.
  const above = useCallAboveChat() && !desktop && chat;
  const besideOrInstead = desktop ? 'beside' : 'instead';
  const chatPlace: CallChatPlace = above ? 'below' : besideOrInstead;
  // A search beside the room takes the member list's place while it is open;
  // a narrower window shows it over the room's right side. A phone keeps
  // its full-page search.
  // The room's width (timeline and side column): where the search bar goes,
  // and whether the column fits beside the timeline.
  const roomScale = useRoomScale();
  const [roomRef, measuredWidth] = useMeasuredWidth();
  const roomWidth = measuredWidth / roomScale;
  // The header has less than that where a call's chat stands beside it.
  const [headerRef, headerWidth] = useMeasuredWidth();
  const [lowRef, low] = useLowRoom(roomScale);
  const [views, setViews] = useState<HTMLElement | null>(null);
  const viewsRef = useCallback(
    (element: HTMLElement | null) => {
      setViews(element);
      return lowRef(element);
    },
    [lowRef]
  );
  const callRoom = useCallRoom(views, above, low, roomScale);
  const sideSearch = useSideSearch();
  const searchOpen =
    sideSearch.open && screenSize !== ScreenSize.Mobile && sideSearchFits(roomWidth);
  // The mentions or the pins take the same place, over a search that is open.
  const beside = useBeside({ roomId, roomWidth, call: callView, chat });
  const unreadMentions = useUnreadMentions(room);
  const besideOpen = !!beside.what && !beside.page;
  const navigate = useNavigate();
  const [membersBeside, setMembersBeside] = useSetting('memberColumn');
  const [membersOverlayRoom, setMembersOverlayRoom] = useState<string>();
  const membersOver = membersOverlayRoom === roomId;
  if (membersOverlayRoom && !membersOver) setMembersOverlayRoom(undefined);
  const closeMembersOverlay = () => setMembersOverlayRoom(undefined);
  // Results beside the room, or the chat beside its call, take the member
  // list's place: the list shows as closed meanwhile, and asked for, it
  // comes back in their place.
  const membersAside = searchOpen || besideOpen || chat;
  const membersOpen = desktop ? membersBeside && !membersAside : membersOver;
  const toggleMembers = () => {
    if (desktop && membersAside) {
      setMembersBeside(true);
      if (chat) setChatOpen(false);
      navigate(
        {
          pathname: sideSearch.location.pathname,
          search: `?${withoutSideSearch(sideSearch.params).toString()}`,
        },
        { replace: true }
      );
    } else if (desktop) setMembersBeside(!membersBeside);
    else setMembersOverlayRoom(membersOver ? undefined : roomId);
  };

  // The room's header runs across the whole room, above the member list or
  // the results beside the timeline, which start below it. Beside a call's
  // chat the call keeps the header to itself and the chat has its own.
  const headerAbove = !chat;
  const header = (
    <PanelErrorBoundary label="Room header" variant="inline">
      <Box
        ref={headerRef}
        shrink="No"
        direction="Column"
        className={classNames(ContainerColor({ variant: 'Surface' }), HeaderOverThread)}
      >
        <RoomViewHeader
          room={room}
          direct={direct}
          width={headerWidth / roomScale}
          aboveResults={searchOpen && headerAbove}
          canInvite={permissions.action('invite')}
          canCall={permissions.stateEvent(StateEvent.GroupCallMemberPrefix)}
          callView={callView}
          pinnedEventIds={details?.pinnedEventIds}
          membersOpen={membersOpen}
          onMembersToggle={toggleMembers}
          beside={beside}
        />
      </Box>
    </PanelErrorBoundary>
  );

  return (
    <RoomWidthContext.Provider value={roomWidth}>
      <Box
        ref={roomRef}
        grow="Yes"
        direction="Column"
        style={{ minWidth: 0, position: 'relative' }}
      >
        {headerAbove && header}
        <Box
          ref={viewsRef}
          grow="Yes"
          direction={above ? 'Column' : 'Row'}
          className={above && low ? LowRoom : undefined}
          // Clear of the window's edge or the keyboard here for both, which halve the rest.
          style={{
            minHeight: 0,
            paddingBottom: above ? 'var(--column-inset-bottom, 0px)' : undefined,
            ...callRoom,
          }}
        >
          {callView && (desktop || above || !chat) && (
            <RoomView
              key="call"
              room={room}
              details={details}
              direct={direct}
              eventId={eventId}
              callAlone={!chat}
              callAbove={above}
              header={headerAbove ? undefined : header}
              callPanel={
                <>
                  <LeftOversOfRoom roomId={roomId} />
                  <Box grow="Yes">
                    <PanelErrorBoundary label="Call" resetKeys={[roomId]}>
                      {details ? (
                        <calls.View key={roomId} details={details} direct={direct} />
                      ) : (
                        <Box grow="Yes" alignItems="Center" justifyContent="Center">
                          <Spinner variant="Secondary" size="400" />
                        </Box>
                      )}
                    </PanelErrorBoundary>
                  </Box>
                </>
              }
            />
          )}
          {(!callView || chat) && (
            <UnderBeside key="chat" hidden={chat && besideOpen}>
              {desktop && chat && <Line variant="Background" direction="Vertical" size="300" />}
              <RoomView
                room={room}
                details={details}
                direct={direct}
                eventId={eventId}
                callChat={chat ? chatPlace : undefined}
              />
            </UnderBeside>
          )}
          {searchOpen && !chat && (
            <UnderBeside hidden={besideOpen}>
              <Line variant="Background" direction="Vertical" size="300" />
              <PanelErrorBoundary label="Search" resetKeys={[roomId]}>
                <LazyPartBoundary label="Search" show="message">
                  <Suspense fallback={null}>
                    <SearchColumn room={room} />
                  </Suspense>
                </LazyPartBoundary>
              </PanelErrorBoundary>
            </UnderBeside>
          )}
          {besideOpen && <Line variant="Background" direction="Vertical" size="300" />}
          <PanelErrorBoundary label="Messages beside the room" resetKeys={[roomId, beside.what]}>
            <BesideColumn
              key={roomId}
              room={room}
              details={details}
              direct={direct}
              eventId={eventId}
              canPin={permissions.stateEvent('m.room.pinned_events')}
              beside={beside}
              unread={unreadMentions}
            />
          </PanelErrorBoundary>
          {desktop && membersOpen && (
            <>
              <Line variant="Background" direction="Vertical" size="300" />
              <PanelErrorBoundary label="Member list" resetKeys={[roomId]}>
                <MembersDrawer
                  roomId={roomId}
                  onClose={() => setMembersBeside(false)}
                  underRoomHeader
                />
              </PanelErrorBoundary>
            </>
          )}
          {!desktop && (
            <DrawerOrModal
              open={membersOver}
              scope="room-members"
              label="Members"
              mobilePresentation="fullscreen"
              requestClose={closeMembersOverlay}
            >
              <MembersDrawer roomId={roomId} onClose={closeMembersOverlay} fill />
            </DrawerOrModal>
          )}
        </Box>
      </Box>
    </RoomWidthContext.Provider>
  );
}

function JoinedRoom({ room, eventId }: { room: RoomSummary; eventId?: string }) {
  const account = useAccount();
  const signIn = useSignIn();
  return (
    <NoticePlaceContext.Provider value={noticePlace(account, signIn, room.roomId)}>
      <JoinedRoomView room={room} eventId={eventId} />
    </NoticePlaceContext.Provider>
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
  const { search, hash } = useLocation();
  const { navigateRoom } = useRoomNavigate(parents);
  useEffect(() => {
    // The rest of the address (via servers, a fragment) goes along.
    const options = { replace: true, state: putRightState() };
    navigateRoom(roomId, eventId, options, thread, { search, hash });
  }, [roomId, eventId, thread, search, hash, navigateRoom]);
  return null;
}

export function Room({ scope }: { scope: 'home' | 'space' }) {
  const { roomIdOrAlias, eventId } = useParams();
  const viaServers = useSearchParamsViaServers();
  const roomId = useSelectedRoom();
  const room = useRoomSummary(roomId ?? '');
  const rooms = useRooms();
  const spaceId = useSpaceIdOptionally();
  const account = useAccount();
  const spaces = useStreamItems('spaces', {}, account);
  const spacesStatus = useStreamStatus('spaces', {}, account);
  const roomsStatus = useStreamStatus('rooms', {}, account);
  const parents = useMemo(() => roomToParentsOf(spaces), [spaces]);
  const [developerTools] = useSetting('developerTools');

  if (!room || room.membership !== 'joined') {
    // A room the account is not in: its public summary, and a way in.
    if (!roomIdOrAlias) return null;
    // Rooms kept from an earlier run do not say that the account is not in it.
    if (roomsStatus === 'refreshing') return null;
    return (
      <JoinBeforeNavigate
        key={roomIdOrAlias}
        roomIdOrAlias={roomId ?? roomIdOrAlias}
        eventId={eventId}
        viaServers={viaServers}
      />
    );
  }

  const viewSpaceTimeline = developerTools && scope === 'space' && room.roomId === spaceId;
  if (room.isSpace && !viewSpaceTimeline) {
    return <PutRight to={getSpacePath(aliasOrRoomId(rooms, room.roomId))} />;
  }
  // A restored address can arrive before the first space snapshot.
  if (spacesStatus === 'loading') return null;
  const inSection =
    // Home lists the direct chats beside the rooms that are in no space.
    (scope === 'home' && (room.isDirect || !parents.has(room.roomId))) ||
    (scope === 'space' &&
      (viewSpaceTimeline || (spaceId && allParents(parents, room.roomId).has(spaceId))));
  if (!inSection) {
    // The room shows while its address moves to the section that holds it,
    // instead of an empty pane.
    return (
      <>
        <CanonicalRoom roomId={room.roomId} eventId={eventId} parents={parents} />
        <PanelErrorBoundary label="Room" resetKeys={[roomId]}>
          <JoinedRoom room={room} eventId={eventId} />
        </PanelErrorBoundary>
      </>
    );
  }

  return (
    <PanelErrorBoundary label="Room" resetKeys={[roomId]}>
      <JoinedRoom room={room} eventId={eventId} />
    </PanelErrorBoundary>
  );
}
