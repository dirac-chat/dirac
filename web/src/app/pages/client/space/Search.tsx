import React from 'react';
import { useAtomValue } from 'jotai';
import { SearchPage } from '../../../features/message-search/SearchPage';
import { useRoomSummary, useRooms } from '../../../hooks/useRooms';
import { useSpaceId } from '../../../hooks/useSpaceRooms';
import { useRecursiveChildRoomScope, useSpaceChildren } from '../../../state/hooks/roomSelectors';
import { mDirectAtom } from '../../../state/mDirectList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { allRoomsAtom } from '../../../state/room-list/roomList';

export function SpaceSearch() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);
  const below = useRecursiveChildRoomScope(
    useRooms(),
    useAtomValue(mDirectAtom),
    useAtomValue(roomToParentsAtom)
  );
  const rooms = useSpaceChildren(allRoomsAtom, spaceId, below);
  // Nothing of one space's search stays on the page of another's.
  return (
    <SearchPage
      key={spaceId}
      rooms={rooms}
      scope={`space:${spaceId}`}
      placeName={space?.name || 'this space'}
    />
  );
}
