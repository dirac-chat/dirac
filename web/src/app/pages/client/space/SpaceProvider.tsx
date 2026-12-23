import React, { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useJoinedSelectedSpace, useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { useRoomSummary } from '../../../hooks/useRooms';
import { SpaceIdProvider } from '../../../hooks/useSpaceRooms';
import { JoinBeforeNavigate } from '../../../features/join-before-navigate';
import { Room } from '../../../features/room';
import { useSearchParamsViaServers } from '../../../hooks/router/useSearchParamsViaServers';
import { PageOverHome } from '../PageOverHome';

type RouteSpaceProviderProps = {
  children: ReactNode;
};
export function RouteSpaceProvider({ children }: RouteSpaceProviderProps) {
  const joinedSpaceId = useJoinedSelectedSpace();
  const selectedSpaceId = useSelectedSpace();
  const room = useRoomSummary(useSelectedRoom() ?? '');
  const { spaceIdOrAlias } = useParams();
  const viaServers = useSearchParamsViaServers();

  if (!joinedSpaceId) {
    if (!spaceIdOrAlias) return null;
    // The space was left while one of its rooms is read: the account is
    // still in the room, which stays and moves to where it is listed now.
    if (room?.membership === 'joined' && !room.isSpace) {
      return (
        <PageOverHome>
          <Room scope="space" />
        </PageOverHome>
      );
    }
    // A space the account is not in: its public summary, and a way in.
    return (
      <PageOverHome>
        <JoinBeforeNavigate
          roomIdOrAlias={selectedSpaceId ?? spaceIdOrAlias}
          viaServers={viaServers}
        />
      </PageOverHome>
    );
  }

  return <SpaceIdProvider value={joinedSpaceId}>{children}</SpaceIdProvider>;
}
