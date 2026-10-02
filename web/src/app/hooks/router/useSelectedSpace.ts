import { useMatch, useParams } from 'react-router-dom';
import { isRoomAlias } from '../../utils/matrix';
import { useRoomIdForAlias } from '../useRooms';
import { getSpaceLobbyPath, getSpaceSearchPath } from '../../pages/pathUtils';

/** The space the address of the page names, by ID. */
export const useSelectedSpace = (): string | undefined => {
  const { spaceIdOrAlias } = useParams();
  const alias = spaceIdOrAlias && isRoomAlias(spaceIdOrAlias) ? spaceIdOrAlias : undefined;
  const aliasSpaceId = useRoomIdForAlias(alias);

  return alias ? aliasSpaceId : spaceIdOrAlias;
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
