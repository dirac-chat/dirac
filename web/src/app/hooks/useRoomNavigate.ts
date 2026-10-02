import { useCallback } from 'react';
import { NavigateOptions, useNavigate } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import {
  getDirectRoomPath,
  getHomeRoomPath,
  getSpacePath,
  getSpaceRoomPath,
} from '../pages/pathUtils';
import { getOrphanParents } from '../utils/room';
import { aliasOrRoomId } from '../state/rooms';
import { useRooms } from './useRooms';
import { roomToParentsAtom } from '../state/room/roomToParents';
import { mDirectAtom } from '../state/mDirectList';
import { useSelectedSpace } from './router/useSelectedSpace';
import { settingsAtom } from '../state/settings';
import { useSetting } from '../state/hooks/settings';

export const useRoomNavigate = () => {
  const navigate = useNavigate();
  const rooms = useRooms();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const mDirects = useAtomValue(mDirectAtom);
  const spaceSelectedId = useSelectedSpace();
  const [developerTools] = useSetting(settingsAtom, 'developerTools');

  const withThreadParam = useCallback((path: string, threadRootId?: string): string => {
    if (!threadRootId) return path;
    const searchParams = new URLSearchParams();
    searchParams.set('thread', threadRootId);
    return `${path}?${searchParams.toString()}`;
  }, []);

  const navigateSpace = useCallback(
    (roomId: string) => {
      const roomIdOrAlias = aliasOrRoomId(rooms, roomId);
      navigate(getSpacePath(roomIdOrAlias));
    },
    [rooms, navigate]
  );

  const navigateRoom = useCallback(
    (roomId: string, eventId?: string, opts?: NavigateOptions, threadRootId?: string) => {
      const roomIdOrAlias = aliasOrRoomId(rooms, roomId);
      const openSpaceTimeline = developerTools && spaceSelectedId === roomId;

      const orphanParents = openSpaceTimeline ? [roomId] : getOrphanParents(roomToParents, roomId);
      if (orphanParents.length > 0) {
        // A room in several spaces opens in the one that is open, else in
        // the first.
        const parentSpace =
          spaceSelectedId && orphanParents.includes(spaceSelectedId)
            ? spaceSelectedId
            : orphanParents[0];

        const pSpaceIdOrAlias = aliasOrRoomId(rooms, parentSpace);

        navigate(
          withThreadParam(
            getSpaceRoomPath(pSpaceIdOrAlias, openSpaceTimeline ? roomId : roomIdOrAlias, eventId),
            threadRootId
          ),
          opts
        );
        return;
      }

      if (mDirects.has(roomId)) {
        navigate(withThreadParam(getDirectRoomPath(roomIdOrAlias, eventId), threadRootId), opts);
        return;
      }

      navigate(withThreadParam(getHomeRoomPath(roomIdOrAlias, eventId), threadRootId), opts);
    },
    [rooms, navigate, spaceSelectedId, roomToParents, mDirects, developerTools, withThreadParam]
  );

  return {
    navigateSpace,
    navigateRoom,
  };
};
