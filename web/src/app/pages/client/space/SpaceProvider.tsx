import React, { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useJoinedSelectedSpace, useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { SpaceIdProvider } from '../../../hooks/useSpaceRooms';
import { JoinBeforeNavigate } from '../../../features/join-before-navigate';
import { useSearchParamsViaServers } from '../../../hooks/router/useSearchParamsViaServers';
import { PageOverHome } from '../PageOverHome';

type RouteSpaceProviderProps = {
  children: ReactNode;
};
export function RouteSpaceProvider({ children }: RouteSpaceProviderProps) {
  const joinedSpaceId = useJoinedSelectedSpace();
  const selectedSpaceId = useSelectedSpace();
  const { spaceIdOrAlias } = useParams();
  const viaServers = useSearchParamsViaServers();

  if (!joinedSpaceId) {
    // A space the account is not in: its public summary, and a way in.
    if (!spaceIdOrAlias) return null;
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
