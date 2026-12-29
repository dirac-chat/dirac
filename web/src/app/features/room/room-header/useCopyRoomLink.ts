import { useCallback, useEffect, useRef } from 'react';
import { useCommand } from '../../../../backend/hooks';
import type { RoomSummary } from '../../../../backend/protocol.gen';
import { usePushNotice } from '../../../hooks/useNotice';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { copyRoomLinkWithVia } from '../../../utils/copyRoomLink';
import { copyToClipboard } from '../../../utils/dom';

type Servers = { roomId: string; known?: string[]; coming?: Promise<string[]> };

/**
 * Copies a link to the room. One without an address is found through servers,
 * which are asked for ahead of time: `prepare` does it again.
 */
export const useCopyRoomLink = ({
  roomId,
  canonicalAlias,
}: Pick<RoomSummary, 'roomId' | 'canonicalAlias'>): { copy: () => void; prepare: () => void } => {
  const command = useCommand();
  const pushNotice = usePushNotice();
  const servers = useRef<Servers>({ roomId });

  const ask = useCallback((): Promise<string[]> => {
    if (servers.current.roomId !== roomId) servers.current = { roomId };
    const own = servers.current;
    if (own.coming) return own.coming;
    const coming = command('room.via', { roomId }).then(
      (known) => {
        own.coming = undefined;
        if (known.length > 0) own.known = known;
        return known;
      },
      (error) => {
        own.coming = undefined;
        throw error;
      }
    );
    own.coming = coming;
    return coming;
  }, [command, roomId]);

  const prepare = useCallback(() => {
    // Whoever copies the link is told if they do not come.
    if (!canonicalAlias) ask().catch(() => undefined);
  }, [ask, canonicalAlias]);
  useEffect(prepare, [prepare]);

  const copy = () => {
    const known = servers.current.roomId === roomId ? servers.current.known : undefined;
    const copied = canonicalAlias
      ? copyToClipboard(getMatrixToRoom(canonicalAlias))
      : copyRoomLinkWithVia(roomId, known ?? ask());
    copied
      .catch(() => false)
      .then((done) => {
        if (!done) pushNotice('Could not copy the link to the room.', 'error');
      });
  };
  return { copy, prepare };
};
