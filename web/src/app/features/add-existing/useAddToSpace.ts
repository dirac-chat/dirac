import { useCallback, useState } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useAlive } from '../../hooks/useAlive';
import { useLastingFailure } from '../../hooks/useLastingFailure';
import { useRooms } from '../../hooks/useRooms';
import { getMxIdServer } from '../../utils/matrix';
import { nameInWords } from '../../utils/nameInWords';
import { useSpaceChildState } from '../space-rooms/spaceChildren';
import { addChildren } from './addChildren';

type Room = { roomId: string; name: string };

/** Names for a sentence. */
export const inWords = (rooms: readonly Room[]): string =>
  rooms.map(({ name }) => nameInWords(name)).join(', ');

/** The same rooms that fail again take the place of their last notice. */
const keyOf = (spaceId: string, wanted: readonly Room[]): string =>
  ['add-existing', spaceId, ...wanted.map(({ roomId }) => roomId).sort()].join(' ');

/**
 * Adds rooms to a space, one after another. The rooms that could not be added
 * go to `onDone` as long as the box is there. Once it is closed they are told
 * over whatever page is open, and can be tried again from there.
 */
export const useAddToSpace = (
  spaceId: string,
  onDone: (failed: Room[], tried: number) => void
): { busy: boolean; add: (roomIds: readonly string[]) => Promise<void> } => {
  const account = useAccount();
  const command = useCommand();
  const rooms = useRooms();
  const { io } = useSpaceChildState();
  const tell = useLastingFailure();
  const alive = useAlive();
  const [busy, setBusy] = useState(false);

  const write = useCallback(
    async (wanted: Room[]): Promise<Room[]> => {
      const failures = await addChildren(
        {
          readChild: (roomId) => io.read(spaceId, roomId),
          writeChild: (roomId, content) => io.write(spaceId, roomId, content),
          via: (roomId) => command('room.via', { roomId }),
        },
        wanted,
        getMxIdServer(account)
      );
      return failures.map(({ room }) => room);
    },
    [account, command, io, spaceId]
  );

  const add = async (roomIds: readonly string[]) => {
    if (busy) return;
    // By now, as later another account's rooms can be the ones that are known.
    const wanted = roomIds.map((roomId) => ({ roomId, name: rooms.get(roomId)?.name || roomId }));
    const space = rooms.get(spaceId)?.name;

    const tellOf = (failed: Room[]) => {
      if (failed.length === 0) return;
      const key = keyOf(spaceId, failed);
      tell(key, {
        message: `Not added to ${space ? nameInWords(space) : 'the space'}: ${inWords(failed)}.`,
        retry: () => {
          tell(key);
          write(failed).then(tellOf);
        },
      });
    };

    setBusy(true);
    tell(keyOf(spaceId, wanted));
    const failed = await write(wanted);
    if (alive()) {
      setBusy(false);
      onDone(failed, wanted.length);
    } else tellOf(failed);
  };
  return { busy, add };
};
