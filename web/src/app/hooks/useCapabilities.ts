import { createContext, useMemo } from 'react';
import type { Capabilities } from '../../types/matrix/capabilities';
import { useServerAnswer } from './useServerAnswer';

const CapabilitiesContext = createContext<Capabilities>({});
export const CapabilitiesProvider = CapabilitiesContext.Provider;

/** What the homeserver of the account this stands in supports; nothing until it answered. */
export const useAccountCapabilities = (): Capabilities => {
  const answer = useServerAnswer('capabilities', '/_matrix/client/v3/capabilities');
  return useMemo(
    () => (answer as { capabilities?: Capabilities } | null | undefined)?.capabilities ?? {},
    [answer]
  );
};
