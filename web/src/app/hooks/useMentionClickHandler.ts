import { KeyboardEvent, MouseEvent, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { getHomeRoomPath, withSearchParam } from '../pages/pathUtils';
import { _RoomSearchParams } from '../pages/paths';
import { useOpenPersonCard } from '../state/personCard';
import { isSpaceRoom, roomIdForAlias } from '../state/rooms';
import { isRoomAlias, isUserId } from '../utils/matrix';
import { useRoomNavigate } from './useRoomNavigate';
import { useRooms } from './useRooms';

type Press = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>;

/**
 * Follows the link to a person, a room or a message that was pressed in this
 * room. A room the user is not in opens as a preview, looked for on the
 * servers the link names.
 */
export const useMentionClickHandler = (roomId: string): ((evt: Press) => void) => {
  const rooms = useRooms();
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const openPersonCard = useOpenPersonCard();

  return useCallback(
    (evt) => {
      evt.preventDefault();
      const {
        mentionId: id,
        mentionEventId: eventId,
        mentionThreadId: thread,
        mentionVia: viaServers,
      } = evt.currentTarget.dataset;
      if (!id) return;
      if (isUserId(id)) {
        openPersonCard(roomId, id, evt.currentTarget.getBoundingClientRect());
        return;
      }

      const knownId = isRoomAlias(id) ? roomIdForAlias(rooms, id) : id;
      const known = knownId ? rooms.get(knownId) : undefined;
      if (known && isSpaceRoom(known)) navigateSpace(known.roomId);
      else if (known) navigateRoom(known.roomId, eventId, undefined, thread);
      else {
        const params: _RoomSearchParams = {
          ...(viaServers && { viaServers }),
          ...(thread && { thread }),
        };
        const path = getHomeRoomPath(id, eventId);
        navigate(Object.keys(params).length > 0 ? withSearchParam(path, params) : path);
      }
    },
    [roomId, rooms, navigate, navigateRoom, navigateSpace, openPersonCard]
  );
};
