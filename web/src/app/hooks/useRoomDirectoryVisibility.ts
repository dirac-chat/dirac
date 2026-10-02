import { useCallback, useEffect } from 'react';
import { useAsyncCallback } from './useAsyncCallback';
import { useCommand } from '../../backend/hooks';

/** Whether a room is listed in its homeserver's directory, and listing it. */
export const useRoomDirectoryVisibility = (roomId: string) => {
  const command = useCommand();
  const path = `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`;

  const [visibilityState, loadVisibility] = useAsyncCallback(
    useCallback(async () => {
      const answer = (await command('raw.request', { method: 'GET', path })) as {
        visibility?: string;
      } | null;
      return answer?.visibility === 'public';
    }, [command, path])
  );

  useEffect(() => {
    loadVisibility().catch(() => undefined);
  }, [loadVisibility]);

  const setVisibility = useCallback(
    async (visibility: boolean) => {
      await command('raw.request', {
        method: 'PUT',
        path,
        body: { visibility: visibility ? 'public' : 'private' },
      });
      await loadVisibility();
    },
    [command, path, loadVisibility]
  );

  return {
    visibilityState,
    setVisibility,
  };
};
