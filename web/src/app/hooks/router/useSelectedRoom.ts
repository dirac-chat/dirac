import { useParams } from 'react-router-dom';
import { isRoomAlias } from '../../utils/matrix';
import { useRoomIdForAlias } from '../useRooms';

/** The room the address of the page names, by ID, where the account knows its alias. */
export const useSelectedRoom = (): string | undefined => {
  const { roomIdOrAlias } = useParams();
  const alias = roomIdOrAlias && isRoomAlias(roomIdOrAlias) ? roomIdOrAlias : undefined;
  const aliasRoomId = useRoomIdForAlias(alias);

  return alias ? aliasRoomId : roomIdOrAlias;
};
