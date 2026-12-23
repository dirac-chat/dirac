import { useQuery } from '@tanstack/react-query';
import { useAccount, useCommand } from '../../backend/hooks';

/**
 * What the homeserver of the account this stands in says about itself at
 * `path`, asked once for each account. Nothing until the answer is there; an
 * app that started without a connection asks again when it has one.
 */
export const useServerAnswer = (name: string, path: string): unknown => {
  const command = useCommand();
  const { data } = useQuery({
    queryKey: [useAccount(), name],
    queryFn: () => command('raw.request', { method: 'GET', path }),
    staleTime: Infinity,
  });
  return data;
};
