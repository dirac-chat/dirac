import { useCallback } from 'react';
import { useAccount, useCommand, useReplica, useSignIn } from '../../../backend/hooks';
import type { StreamStore } from '../../../backend/replica';
import { useAlive } from '../../hooks/useAlive';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { chatWith, newChatRequest } from './newChat';

/** How long a chat that was made can take to reach the list of rooms. */
const ARRIVAL_MS = 15_000;

const arrived = (rooms: StreamStore, there: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    let unsubscribe = () => {};
    let timer: number | undefined;
    const look = () => {
      if (!there()) return;
      unsubscribe();
      window.clearTimeout(timer);
      resolve();
    };
    unsubscribe = rooms.subscribe(look);
    timer = window.setTimeout(() => {
      unsubscribe();
      resolve();
    }, ARRIVAL_MS);
    look();
  });

/**
 * Makes a chat with someone and opens it once it is in the list of rooms. It
 * is asked for once: where the answer was lost the chat may be there, and is
 * looked for before another is made.
 */
export const useStartChat = (): ((userId: string, encrypted: boolean) => Promise<void>) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  const alive = useAlive();
  const { navigateRoom } = useRoomNavigate();
  return useCallback(
    async (userId, encrypted) => {
      const rooms = replica.store('rooms', {}, account, signIn);
      let roomId = chatWith(rooms.all(), userId);
      if (!roomId) {
        ({ roomId } = await command('room.create', { request: newChatRequest(userId, encrypted) }));
        const made = roomId;
        await arrived(rooms, () => rooms.get(made)?.membership === 'joined');
      }
      if (alive()) navigateRoom(roomId);
    },
    [command, account, signIn, replica, alive, navigateRoom]
  );
};
