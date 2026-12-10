import { useCallback } from 'react';
import { useKeptRead } from './useKeptRead';
import { useAccount, useCommand, useSignIn } from '../../backend/hooks';

/**
 * Whether a room is listed in its homeserver's directory, and listing it.
 * The answer stays while it is read again after a change.
 */
export const useRoomDirectoryVisibility = (roomId: string) => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const path = `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`;

  const visibility = useKeptRead({
    view: [account, signIn ?? null, 'room-directory-visibility', roomId],
    read: useCallback(async () => {
      const answer = (await command('raw.request', { method: 'GET', path })) as {
        visibility?: string;
      } | null;
      return answer?.visibility === 'public';
    }, [command, path]),
  });
  const { refetch } = visibility;

  const setVisibility = useCallback(
    async (listed: boolean) => {
      await command('raw.request', {
        method: 'PUT',
        path,
        body: { visibility: listed ? 'public' : 'private' },
      });
      await refetch();
    },
    [command, path, refetch]
  );

  return {
    visibility,
    setVisibility,
  };
};
