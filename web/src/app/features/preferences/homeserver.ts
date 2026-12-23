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
