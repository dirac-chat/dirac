import React, { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useAccount, useStreamStatus } from '../../../../backend/hooks';
import { JoinBeforeNavigate } from '../../../features/join-before-navigate';
import { useSearchParamsViaServers } from '../../../hooks/router/useSearchParamsViaServers';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useJoinedSelectedSpace, useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { useRoomSummary } from '../../../hooks/useRooms';
import { SpaceIdProvider } from '../../../hooks/useSpaceRooms';
import { isChatRoom } from '../../../state/rooms';
import { PageOverHome } from '../PageOverHome';

/** The space the address names, around its list and its page; or else the way into it. */
export function RouteSpaceProvider({ children }: { children: ReactNode }) {
  const { spaceIdOrAlias = '' } = useParams();
  const viaServers = useSearchParamsViaServers();
  const spaceId = useSelectedSpace();
  const joinedSpaceId = useJoinedSelectedSpace();
  const room = useRoomSummary(useSelectedRoom() ?? '');
  const roomsStatus = useStreamStatus('rooms', {}, useAccount());

  // A room that is open outlives its space: its page finds the list that has
  // the room now, and goes there with what was being written.
  const named = spaceId ?? spaceIdOrAlias;
  const roomStays = isChatRoom(room) && room?.membership === 'joined';
  if (joinedSpaceId === undefined && !roomStays) {
    // Rooms kept from an earlier run do not say that the account is not in it.
    if (roomsStatus === 'refreshing') return null;
    return (
      <PageOverHome>
        <JoinBeforeNavigate key={named} roomIdOrAlias={named} viaServers={viaServers} />
      </PageOverHome>
    );
  }
  return <SpaceIdProvider value={named}>{children}</SpaceIdProvider>;
}
