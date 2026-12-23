import { useCallback, useContext } from 'react';
import { useCommand } from '../../backend/hooks';
import { ReadFailuresContext } from '../features/room/NoticeToasts';
import { getMatrixToRoom } from '../plugins/matrix-to';
import { aliasOrRoomId } from '../state/rooms';
import { copyRoomLinkWithVia } from '../utils/copyRoomLink';
import { copyToClipboard } from '../utils/dom';
import { isRoomAlias } from '../utils/matrix';
import { useRooms } from './useRooms';

/**
 * Copies the link to a room or space of the account, or says that it could
 * not, where failures of the lists are told: also when no room is open.
 * Within the click, as in v1.9.3: a browser may refuse a later write. A link
 * by room ID only works with servers to reach the room through, so the
 * clipboard gets it once they are looked up, never without them.
 */
export const useCopyRoomLink = (kind: 'room' | 'space'): ((roomId: string) => void) => {
  const rooms = useRooms();
  const command = useCommand();
  const reportFailure = useContext(ReadFailuresContext);
  return useCallback(
    (roomId: string) => {
      const key = `link ${roomId}`;
      const copy = () => {
        reportFailure(key);
        const roomIdOrAlias = aliasOrRoomId(rooms, roomId);
        const copied = isRoomAlias(roomIdOrAlias)
          ? copyToClipboard(getMatrixToRoom(roomIdOrAlias))
          : copyRoomLinkWithVia(roomIdOrAlias, command('room.via', { roomId }));
        copied.then((done) => {
          if (done) return;
          reportFailure(key, { message: `Could not copy the link to the ${kind}.`, retry: copy });
        });
      };
      copy();
    },
    [rooms, command, reportFailure, kind]
  );
};
