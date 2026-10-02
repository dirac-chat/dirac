import { useParams } from 'react-router-dom';
import { isRoomAlias } from '../../utils/matrix';
import { roomIdForAlias } from '../../state/rooms';
import { useRooms } from '../useRooms';

export const useSelectedRoom = (): string | undefined => {
  const rooms = useRooms();

  const { roomIdOrAlias } = useParams();
  const roomId =
    roomIdOrAlias && isRoomAlias(roomIdOrAlias)
      ? roomIdForAlias(rooms, roomIdOrAlias)
      : roomIdOrAlias;

  return roomId;
};
