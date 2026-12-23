import { useQueryClient } from '@tanstack/react-query';
import type { Capabilities } from '../../../types/matrix/capabilities';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';

// The keys are those of the client's own reads (`ClientCapabilities`): what
// it knows of the open account is not asked for a second time.

/** What the account's homeserver lets its users do, with why it did not say so. */
export const useAllowedRead = (): {
  /** Undefined until it said so. */
  allowed: Capabilities | undefined;
  asking: boolean;
  /** It did not answer: it can be asked again. */
  failed: boolean;
  ask: () => Promise<unknown>;
} => {
  const command = useCommand();
  const account = useAccount();
  const queries = useQueryClient();
  const { data, refreshing, error, refetch } = useKeptRead({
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
  return {
    allowed: (data as { capabilities?: Capabilities } | null | undefined)?.capabilities,
    asking: refreshing,
    failed: !!error,
    ask: refetch,
  };
};

/** What the account's homeserver lets its users change; undefined until it said so. */
export const useAllowed = (): Capabilities | undefined => useAllowedRead().allowed;
