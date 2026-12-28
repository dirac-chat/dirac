import { useNavigate } from 'react-router-dom';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { useRooms } from '../../../hooks/useRooms';
import { useSpaceIdOptionally } from '../../../hooks/useSpaceRooms';
import { getHomeSearchPath, getSpaceSearchPath, withSearchParam } from '../../../pages/pathUtils';
import { aliasOrRoomId } from '../../../state/rooms';
import { fullPageSearch, useSideSearch } from '../side-search/sideSearch';

/**
 * Opens the search of messages as a page: for this room, or with the search
 * that was sent beside it before the window became too narrow for that.
 */
export const useSearchPage = ({
  roomId,
  encrypted,
}: Pick<RoomSummary, 'roomId' | 'encrypted'>): (() => void) => {
  const navigate = useNavigate();
  const rooms = useRooms();
  const spaceId = useSpaceIdOptionally();
  const { open, params } = useSideSearch();
  return () => {
    const path = spaceId ? getSpaceSearchPath(aliasOrRoomId(rooms, spaceId)) : getHomeSearchPath();
    navigate(
      open && params.has('mode')
        ? `${path}?${fullPageSearch(params)}`
        : withSearchParam(path, {
            mode: encrypted ? 'encrypted' : 'unencrypted',
            rooms: roomId,
          })
    );
  };
};
