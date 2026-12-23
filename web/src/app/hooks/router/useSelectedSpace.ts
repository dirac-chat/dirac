import { useMatch, useParams } from 'react-router-dom';
import { isRoomAlias } from '../../utils/matrix';
import { useSpaces } from '../../state/hooks/roomSelectors';
import { allRoomsAtom } from '../../state/room-list/roomList';
import { useRoomIdForAlias, useRooms } from '../useRooms';
import { getSpaceLobbyPath, getSpaceSearchPath } from '../../pages/pathUtils';

/** The space the address of the page names, by ID. */
export const useSelectedSpace = (): string | undefined => {
  const { spaceIdOrAlias } = useParams();
  const alias = spaceIdOrAlias && isRoomAlias(spaceIdOrAlias) ? spaceIdOrAlias : undefined;
  const aliasSpaceId = useRoomIdForAlias(alias);

  return alias ? aliasSpaceId : spaceIdOrAlias;
};

/**
 * That space, when the account is in it. Only then does the address have the
 * space's list and pages: any other address of one part leads here too
 * (`/:spaceIdOrAlias/`), and shows the way into what it names.
 */
export const useJoinedSelectedSpace = (): string | undefined => {
  const joinedSpaces = useSpaces(useRooms(), allRoomsAtom);
  const spaceId = useSelectedSpace();
  return spaceId && joinedSpaces.includes(spaceId) ? spaceId : undefined;
};

export const useSpaceLobbySelected = (spaceIdOrAlias: string): boolean => {
  const match = useMatch({
    path: decodeURIComponent(getSpaceLobbyPath(spaceIdOrAlias)),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};

export const useSpaceSearchSelected = (spaceIdOrAlias: string): boolean => {
  const match = useMatch({
    path: decodeURIComponent(getSpaceSearchPath(spaceIdOrAlias)),
    caseSensitive: true,
    end: false,
  });

  return !!match;
};
