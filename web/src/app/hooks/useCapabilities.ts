import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccount, useCommand } from '../../backend/hooks';
import type { Capabilities } from '../../types/matrix/capabilities';

const CapabilitiesContext = createContext<Capabilities | null>(null);

export const CapabilitiesProvider = CapabilitiesContext.Provider;

export function useCapabilities(): Capabilities {
  const capabilities = useContext(CapabilitiesContext);
  if (!capabilities) throw new Error('Capabilities are not provided!');
  return capabilities;
}

const NONE: Capabilities = {};

/**
 * What the homeserver of the account this stands in can do, asked once for
 * each account: also where that is not the account open in the app. None
 * until the answer is there.
 */
export const useAccountCapabilities = (): Capabilities => {
  const command = useCommand();
  const { data } = useQuery({
    queryKey: [useAccount(), 'capabilities'],
    queryFn: () =>
      command('raw.request', { method: 'GET', path: '/_matrix/client/v3/capabilities' }),
    staleTime: Infinity,
  });
  return (data as { capabilities?: Capabilities } | null | undefined)?.capabilities ?? NONE;
};
