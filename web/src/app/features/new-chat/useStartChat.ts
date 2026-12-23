import { useCallback } from 'react';
import {
  useAccount,
  useCommand,
  useReplica,
  useSignIn,
  useStreamStatus,
} from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import type { StreamStore } from '../../../backend/replica';
import { ErrorCode } from '../../cs-errorcode';
import { useAlive } from '../../hooks/useAlive';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { findChat } from './findChat';
import { chatWith, newChatRequest } from './newChat';

/** How long a chat can take to reach the list of rooms. */
const ARRIVAL_MS = 15_000;
/** How long the first sync is waited for before the homeserver is asked. */
const SYNC_MS = 10_000;

const DIRECT = { type: 'm.direct', afterSync: true } as const;

/** Waits until a stream has something, but no longer than `ms`. */
const until = (store: StreamStore, there: () => boolean, ms: number): Promise<void> =>
  new Promise((resolve) => {
    let unsubscribe = () => {};
    let timer: number | undefined;
    const look = () => {
      if (!there()) return;
      unsubscribe();
      window.clearTimeout(timer);
      resolve();
    };
    unsubscribe = store.subscribe(look);
    timer = window.setTimeout(() => {
      unsubscribe();
      resolve();
    }, ms);
    look();
  });

/**
 * Opens the chat with someone, making it where there is none, once it is in
 * the list of rooms. One is made only when it is known that there is none
 * (`looking` is told while that is asked), and asked for once: a lost answer
 * may have made it.
 */
export const useStartChat = (): ((
  userId: string,
  encrypted: boolean,
  looking: (now: boolean) => void
) => Promise<void>) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const replica = useReplica();
  const alive = useAlive();
  const { navigateRoom } = useRoomNavigate();
  // Open while someone is picked, so that it is known by the time of a press.
  useStreamStatus('accountData', DIRECT, account);
  return useCallback(
    async (userId, encrypted, looking) => {
      const rooms = replica.store('rooms', {}, account, signIn);
      const direct = replica.store('accountData', DIRECT, account, signIn);
      const get = (path: string) => command('raw.request', { method: 'GET', path });

      const directList = async (): Promise<unknown> => {
        const known = () => direct.get() !== undefined;
        if (!known()) {
          looking(true);
          await until(direct, known, SYNC_MS);
        }
        if (known()) return direct.get();
        const path = `/_matrix/client/v3/user/${encodeURIComponent(account)}/account_data/m.direct`;
        return get(path).catch((error) => {
          // An account that never had a chat.
          if (error instanceof BackendError && error.errcode === ErrorCode.M_NOT_FOUND) return null;
          throw error;
        });
      };
      const joinedRooms = async (): Promise<string[]> => {
        looking(true);
        const answer = await get('/_matrix/client/v3/joined_rooms');
        const { joined_rooms: joined } = (answer ?? {}) as { joined_rooms?: unknown };
        if (!Array.isArray(joined))
          throw new Error('The homeserver did not say which rooms you are in.');
        return joined;
      };

      const there = await findChat(userId, {
        chat: () => chatWith(rooms.all(), userId),
        open: (roomId) => {
          const room = rooms.get(roomId);
          return room && room.membership === 'joined' && !room.tombstoned && !room.isSpace;
        },
        direct: directList,
        joined: joinedRooms,
      }).finally(() => looking(false));
      const roomId =
        there ??
        (await command('room.create', { request: newChatRequest(userId, encrypted) })).roomId;
      await until(rooms, () => rooms.get(roomId)?.membership === 'joined', ARRIVAL_MS);
      if (alive()) navigateRoom(roomId);
    },
    [command, account, signIn, replica, alive, navigateRoom]
  );
};
