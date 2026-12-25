import React, { ReactNode, useEffect, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { Box, Icon, IconButton, Icons, Spinner, Text } from 'folds';
import { useAccount, useCommand } from '../../../backend/hooks';
import { RoomType } from '../../../types/matrix/room';
import { Page, PageHeader } from '../../components/page';
import { IRoomSummary, RoomSummaryLoader } from '../../components/RoomSummaryLoader';
import { AsyncState, AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useJoinedRoomId } from '../../hooks/useJoinedRoomId';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomSummary } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { isCreatedRoomAwaited } from '../../state/createdRooms';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { roomAvatarMxc } from '../../state/rooms';
import { getMxIdLocalPart } from '../../utils/matrix';
import { reasonOf } from '../../utils/reasonOf';
import { JoinCard, Joining } from './JoinCard';
import * as css from './joinPage.css';

/** The bar above the page. On a phone it has the way back to the list. */
function Bar({ children }: { children?: ReactNode }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setListOpen = useSetMobileNavOpen();
  return (
    <PageHeader balance={phone}>
      <Box grow="Yes" alignItems="Center" gap="200">
        {phone && (
          <IconButton aria-label="Back" onClick={() => setListOpen(true)}>
            <Icon src={Icons.ArrowLeft} />
          </IconButton>
        )}
        {children}
      </Box>
    </PageHeader>
  );
}

function Address({ children }: { children: string }) {
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The room that was here can have gone with the focus in its message box.
  // What is still typed for it must press nothing.
  useEffect(() => {
    const { activeElement } = document;
    if (!activeElement || activeElement === document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, []);

  return (
    <Box grow="Yes" justifyContent="Center" style={{ minWidth: 0 }}>
      <Text ref={headingRef} as="h1" size="H3" className={css.Address} tabIndex={-1} truncate>
        {children}
      </Text>
    </Box>
  );
}

const joiningOf = (state: AsyncState<unknown>, isIn: boolean): Joining => {
  if (isIn) return { step: 'in' };
  switch (state.status) {
    case AsyncStatus.Idle:
      return { step: 'out' };
    case AsyncStatus.Error:
      return { step: 'refused', reason: reasonOf(state.error) };
    // Joined, it is in the account's list only with the next sync.
    default:
      return { step: 'joining' };
  }
};

type JoinBeforeNavigateProps = {
  roomIdOrAlias: string;
  /** The message to open the room at. */
  eventId?: string;
  viaServers?: string[];
};

function Invitation({
  roomIdOrAlias,
  eventId,
  viaServers,
  told,
}: JoinBeforeNavigateProps & { told: IRoomSummary | undefined }) {
  const command = useCommand();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const joinedRoomId = useJoinedRoomId(useAtomValue(allRoomsAtom), roomIdOrAlias);
  const summary = useRoomSummary(joinedRoomId ?? '');
  const own = joinedRoomId === undefined ? undefined : summary;
  const [state, join] = useAsyncCallback(() =>
    command('room.join', { idOrAlias: roomIdOrAlias, via: viaServers ?? [] })
  );

  const isSpace = own ? own.isSpace : told?.room_type === RoomType.Space;
  const view = () => {
    if (joinedRoomId === undefined) return;
    if (isSpace) navigateSpace(joinedRoomId);
    else navigateRoom(joinedRoomId, eventId);
  };
  return (
    <JoinCard
      roomIdOrAlias={roomIdOrAlias}
      name={own?.name || told?.name || getMxIdLocalPart(roomIdOrAlias) || roomIdOrAlias}
      topic={own?.topic || told?.topic || roomIdOrAlias}
      avatarMxc={own ? roomAvatarMxc(own) : told?.avatar_url}
      memberCount={own?.joinedCount ?? told?.num_joined_members}
      isSpace={isSpace}
      joining={joiningOf(state, joinedRoomId !== undefined)}
      onJoin={join}
      onView={view}
    />
  );
}

/**
 * Stands in the place of a room or a space the account is not in, and leads
 * into it. For each address it is given a key of its own.
 */
export function JoinBeforeNavigate(props: JoinBeforeNavigateProps) {
  const { roomIdOrAlias, viaServers } = props;
  const account = useAccount();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;

  // It is on its way: joining it would be no use.
  if (isCreatedRoomAwaited(account, roomIdOrAlias)) {
    return (
      <Page>
        {phone && <Bar />}
        <Box
          grow="Yes"
          alignItems="Center"
          justifyContent="Center"
          data-testid="created-room-awaited"
        >
          <Spinner size="600" variant="Secondary" />
        </Box>
      </Page>
    );
  }
  return (
    <Page>
      <Bar>
        <Address>{roomIdOrAlias}</Address>
      </Bar>
      <div className={css.Middle}>
        <RoomSummaryLoader roomIdOrAlias={roomIdOrAlias} viaServers={viaServers}>
          {(told) => <Invitation {...props} told={told} />}
        </RoomSummaryLoader>
      </div>
    </Page>
  );
}
