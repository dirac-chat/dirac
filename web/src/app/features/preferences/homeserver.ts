import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Capabilities } from '../../../types/matrix/capabilities';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';

// The keys are those of the client's own reads (`ClientCapabilities`): what
// it knows of the open account is not asked for a second time.

/** What the account's homeserver lets its users change; undefined until it said so. */
export const useAllowed = (): Capabilities | undefined => {
  const command = useCommand();
  const account = useAccount();
  const queries = useQueryClient();
  const { data } = useKeptRead({
    view: [account, 'allowed'],
    fresh: Infinity,
    read: () =>
      queries.fetchQuery({
        queryKey: [account, 'capabilities'],
        queryFn: () =>
          command('raw.request', { method: 'GET', path: '/_matrix/client/v3/capabilities' }),
        staleTime: Infinity,
      }),
  });
  return (data as { capabilities?: Capabilities } | null | undefined)?.capabilities;
};

/** Asks how large a file the account's homeserver takes; it is asked once. */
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
