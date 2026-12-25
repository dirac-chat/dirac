import { SyntheticEvent, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { getHomeRoomPath, withSearchParam } from '../pages/pathUtils';
import { _RoomSearchParams } from '../pages/paths';
import { useOpenPersonCard } from '../state/personCard';
import { isSpaceRoom } from '../state/rooms';
import { isUserId } from '../utils/matrix';
import { useRoomNavigate } from './useRoomNavigate';
import { useRooms } from './useRooms';

/**
 * Follows the link to a person, a room or a message that was pressed in this
 * room, and nothing that the link stands in. A room the user is not in opens
 * as a preview, looked for on the servers the link names.
 */
export const useMentionClickHandler = (
  roomId: string
): ((evt: SyntheticEvent<HTMLElement>) => void) => {
  const rooms = useRooms();
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const openPersonCard = useOpenPersonCard();

  return useCallback(
    (evt) => {
      const {
        mentionId: id,
        mentionEventId: eventId,
        mentionThreadId: thread,
        mentionVia: viaServers,
      } = evt.currentTarget.dataset;
      if (id === undefined) return;
      evt.preventDefault();
      evt.stopPropagation();
      if (isUserId(id)) {
        openPersonCard(roomId, id, evt.currentTarget.getBoundingClientRect());
        return;
      }

      const known = rooms.get(id);
      if (known && isSpaceRoom(known)) navigateSpace(id);
      else if (known) navigateRoom(id, eventId, undefined, thread);
      else {
        const params: _RoomSearchParams = {};
        if (viaServers) params.viaServers = viaServers;
        if (thread) params.thread = thread;
        const preview = getHomeRoomPath(id, eventId);
        navigate(viaServers || thread ? withSearchParam(preview, params) : preview);
      }
    },
    [roomId, rooms, navigate, navigateRoom, navigateSpace, openPersonCard]
  );
};
