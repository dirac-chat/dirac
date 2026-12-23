import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAccount, useCommand } from '../../backend/hooks';

/**
 * Asks how large a file the account's homeserver takes. The key is that of the
 * client's own read (`ClientCapabilities`): it is asked once for each account.
 */
export const useAskUploadLimit = (): (() => Promise<number>) => {
  const command = useCommand();
  const account = useAccount();
  const queries = useQueryClient();
  return useCallback(async () => {
    try {
      const config = (await queries.fetchQuery({
        queryKey: [account, 'media-config'],
        queryFn: () =>
          command('raw.request', { method: 'GET', path: '/_matrix/client/v1/media/config' }),
        staleTime: Infinity,
      })) as { 'm.upload.size'?: unknown } | null;
      const limit = config?.['m.upload.size'];
      return typeof limit === 'number' && limit > 0 ? limit : Infinity;
    } catch {
      // Without an answer the homeserver judges the file itself.
      return Infinity;
    }
  }, [command, account, queries]);
};
