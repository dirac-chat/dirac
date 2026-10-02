import React, { ReactNode } from 'react';
import { Box, Text } from 'folds';
import { useRooms } from '../../../hooks/useRooms';
import { useSpaces } from '../../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { useSelectedSpace } from '../../../hooks/router/useSelectedSpace';
import { SpaceIdProvider } from '../../../hooks/useSpaceRooms';

type RouteSpaceProviderProps = {
  children: ReactNode;
};
export function RouteSpaceProvider({ children }: RouteSpaceProviderProps) {
  const rooms = useRooms();
  const joinedSpaces = useSpaces(rooms, allRoomsAtom);
  const selectedSpaceId = useSelectedSpace();

  if (!selectedSpaceId || !joinedSpaces.includes(selectedSpaceId)) {
    // Joining a space from its address has not moved to the backend yet.
    return (
      <Box grow="Yes" alignItems="Center" justifyContent="Center">
        <Text>You are not in this space.</Text>
      </Box>
    );
  }

  return (
    <SpaceIdProvider key={selectedSpaceId} value={selectedSpaceId}>
      {children}
    </SpaceIdProvider>
  );
}
