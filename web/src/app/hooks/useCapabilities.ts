import { createContext, useContext } from 'react';
import type { Capabilities } from '../../types/matrix/capabilities';
import { useServerAnswer } from './useServerAnswer';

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
  const answer = useServerAnswer('capabilities', '/_matrix/client/v3/capabilities');
  return (answer as { capabilities?: Capabilities } | null | undefined)?.capabilities ?? NONE;
};
