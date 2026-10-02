import React, { ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { useRooms } from '../../../hooks/useRooms';
import { useSpaces } from '../../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { SpaceIdProvider } from '../../../hooks/useSpaceRooms';
import { JoinBeforeNavigate } from '../../../features/join-before-navigate';
import { useSearchParamsViaServers } from '../../../hooks/router/useSearchParamsViaServers';

type RouteSpaceProviderProps = {
  children: ReactNode;
};
export function RouteSpaceProvider({ children }: RouteSpaceProviderProps) {
  const rooms = useRooms();
  const joinedSpaces = useSpaces(rooms, allRoomsAtom);
  const selectedSpaceId = useSelectedSpace();
  const { spaceIdOrAlias } = useParams();
  const viaServers = useSearchParamsViaServers();

  if (!selectedSpaceId || !joinedSpaces.includes(selectedSpaceId)) {
    // A space the account is not in: its public summary, and a way in.
    if (!spaceIdOrAlias) return null;
    return (
      <JoinBeforeNavigate
        roomIdOrAlias={selectedSpaceId ?? spaceIdOrAlias}
        viaServers={viaServers}
      />
    );
  }

  return (
    <SpaceIdProvider key={selectedSpaceId} value={selectedSpaceId}>
      {children}
    </SpaceIdProvider>
  );
}
