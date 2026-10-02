import { ReactEventHandler, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRoomNavigate } from './useRoomNavigate';
import { isRoomId, isUserId } from '../utils/matrix';
import { getHomeRoomPath, withSearchParam } from '../pages/pathUtils';
import { _RoomSearchParams } from '../pages/paths';
import { useOpenUserRoomProfile } from '../state/hooks/userRoomProfile';
import { useSpaceIdOptionally } from './useSpaceRooms';
import { useRooms } from './useRooms';
import { isSpaceRoom } from '../state/rooms';

export const useMentionClickHandler = (roomId: string): ReactEventHandler<HTMLElement> => {
  const rooms = useRooms();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const navigate = useNavigate();
  const openProfile = useOpenUserRoomProfile();
  const spaceId = useSpaceIdOptionally();

  const handleClick: ReactEventHandler<HTMLElement> = useCallback(
    (evt) => {
      const target = evt.currentTarget;
      const mentionId = target.getAttribute('data-mention-id');
      if (typeof mentionId !== 'string') return;

      if (isUserId(mentionId)) {
        evt.stopPropagation();
        evt.preventDefault();
        openProfile(roomId, spaceId ?? undefined, mentionId, target.getBoundingClientRect());
        return;
      }

      const eventId = target.getAttribute('data-mention-event-id') || undefined;
      const threadRootId = target.getAttribute('data-mention-thread-root-id') || undefined;
      const mentioned = isRoomId(mentionId) ? rooms.get(mentionId) : undefined;
      if (mentioned) {
        evt.stopPropagation();
        evt.preventDefault();
        if (isSpaceRoom(mentioned)) navigateSpace(mentionId);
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
        Object.keys(searchParams).length > 0
          ? withSearchParam<_RoomSearchParams>(path, searchParams)
          : path
      );
    },
    [rooms, navigate, navigateRoom, navigateSpace, roomId, spaceId, openProfile]
  );

  return handleClick;
};
