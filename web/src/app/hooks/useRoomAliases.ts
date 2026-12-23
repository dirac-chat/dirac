import { useCallback } from 'react';
import { useAlive } from './useAlive';
import { KeptRead, useKeptRead } from './useKeptRead';
import { useAccount, useCommand, useSignIn } from '../../backend/hooks';

/**
 * The addresses the account's homeserver has for a room. The list stays on
 * screen while it is read again after an address is added or removed.
 */
export const useLocalAliases = (
  roomId: string
): {
  localAliases: KeptRead<string[]>;
  addLocalAlias: (alias: string) => Promise<void>;
  removeLocalAlias: (alias: string) => Promise<void>;
} => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const alive = useAlive();

  const localAliases = useKeptRead({
    view: [account, signIn ?? null, 'room-aliases', roomId],
    read: useCallback(async () => {
      const answer = (await command('raw.request', {
        method: 'GET',
        path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/aliases`,
      })) as { aliases?: string[] } | null;
      return answer?.aliases ?? [];
    }, [command, roomId]),
  });
  const { refetch } = localAliases;

  const addLocalAlias = useCallback(
    async (alias: string) => {
      await command('raw.request', {
        method: 'PUT',
        path: `/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`,
        body: { room_id: roomId },
      });
      if (alive()) await refetch();
    },
    [command, roomId, refetch, alive]
  );

  const removeLocalAlias = useCallback(
    async (alias: string) => {
      await command('raw.request', {
        method: 'DELETE',
        path: `/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`,
      });
      if (alive()) await refetch();
    },
    [command, refetch, alive]
  );

  return {
    localAliases,
    addLocalAlias,
    removeLocalAlias,
  };
};
