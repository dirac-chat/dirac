import { getMatrixToRoom } from '../plugins/matrix-to';
import { copyToClipboard, copyToClipboardWhenReady } from './dom';

/** Copy a room ID link once the servers needed to route to it are available. */
export const copyRoomLinkWithVia = (
  roomId: string,
  via: string[] | Promise<string[]>
): Promise<boolean> => {
  if (Array.isArray(via)) {
    return via.length ? copyToClipboard(getMatrixToRoom(roomId, via)) : Promise.resolve(false);
  }
  return copyToClipboardWhenReady(
    via.then((servers) => {
      if (servers.length === 0) throw new Error('No routing servers are available');
      return getMatrixToRoom(roomId, servers);
    })
  );
};
