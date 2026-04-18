import { ReactEventHandler, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRoomNavigate } from './useRoomNavigate';
import { useMatrixClient } from './useMatrixClient';
import { isRoomId, isUserId } from '../utils/matrix';
import { getHomeRoomPath, withSearchParam } from '../pages/pathUtils';
import { _RoomSearchParams } from '../pages/paths';
import { useOpenUserRoomProfile } from '../state/hooks/userRoomProfile';
import { useSpaceOptionally } from './useSpace';

export const useMentionClickHandler = (roomId: string): ReactEventHandler<HTMLElement> => {
  const mx = useMatrixClient();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const navigate = useNavigate();
  const openProfile = useOpenUserRoomProfile();
  const space = useSpaceOptionally();

  const handleClick: ReactEventHandler<HTMLElement> = useCallback(
    (evt) => {
      const target = evt.currentTarget;
      const mentionId = target.getAttribute('data-mention-id');
      if (typeof mentionId !== 'string') return;

      if (isUserId(mentionId)) {
        evt.stopPropagation();
        evt.preventDefault();
        openProfile(roomId, space?.roomId, mentionId, target.getBoundingClientRect());
        return;
      }

      const eventId = target.getAttribute('data-mention-event-id') || undefined;
      const threadRootId = target.getAttribute('data-mention-thread-root-id') || undefined;
      if (isRoomId(mentionId) && mx.getRoom(mentionId)) {
        evt.stopPropagation();
        evt.preventDefault();
        if (mx.getRoom(mentionId)?.isSpaceRoom()) navigateSpace(mentionId);
        else navigateRoom(mentionId, eventId, undefined, threadRootId);
        return;
      }

      const viaServers = target.getAttribute('data-mention-via') || undefined;
      const path = getHomeRoomPath(mentionId, eventId);
      const searchParams: _RoomSearchParams = {
        ...(viaServers ? { viaServers } : {}),
        ...(threadRootId ? { thread: threadRootId } : {}),
      };

      evt.stopPropagation();
      evt.preventDefault();
      navigate(
        Object.keys(searchParams).length > 0 ? withSearchParam<_RoomSearchParams>(path, searchParams) : path
      );
    },
    [mx, navigate, navigateRoom, navigateSpace, roomId, space, openProfile]
  );

  return handleClick;
};
