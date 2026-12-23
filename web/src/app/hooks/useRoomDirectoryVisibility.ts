import { useCallback, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { keptReadKey, useKeptRead } from './useKeptRead';
import { useAccount, useCommand, useSignIn } from '../../backend/hooks';

/**
 * Whether a room is listed in its homeserver's directory, and listing it.
 * What the homeserver took is not asked for again.
 */
export const useRoomDirectoryVisibility = (roomId: string) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const client = useQueryClient();
  const path = `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`;
  const view = useMemo(
    () => [account, signIn ?? null, 'room-directory-visibility', roomId],
    [account, signIn, roomId]
  );

  const visibility = useKeptRead({
    view,
    read: useCallback(async () => {
      const answer = (await command('raw.request', { method: 'GET', path })) as {
        visibility?: string;
      } | null;
      return answer?.visibility === 'public';
    }, [command, path]),
  });

  const setVisibility = useCallback(
    async (listed: boolean) => {
      await command('raw.request', {
        method: 'PUT',
        path,
        body: { visibility: listed ? 'public' : 'private' },
      });
      const queryKey = keptReadKey(view, undefined);
      // A read on its way may still tell of before.
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, listed);
    },
    [command, path, client, view]
  );

  return {
    visibility,
    setVisibility,
  };
};
