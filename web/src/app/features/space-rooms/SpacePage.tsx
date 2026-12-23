import React from 'react';
import { useSpaceId } from '../../hooks/useSpaceRooms';
import { BrowseRooms } from './BrowseRooms';

/** The page of the space that is open. */
export function SpacePage() {
  return <BrowseRooms spaceId={useSpaceId()} />;
}
