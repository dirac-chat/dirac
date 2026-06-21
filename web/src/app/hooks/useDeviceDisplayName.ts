import { useMemo } from 'react';
import { clientDisplayName, useClientConfig } from './useClientConfig';
import { getDeviceDisplayName } from '../utils/deviceName';

// The Matrix device display name for this session: the client name plus the
// running platform and a random instance id (e.g. "Dirac Desktop (Windows) ·
// brave-otter"). Memoized so the random suffix stays stable across re-renders
// and login retries within a single mount.
export const useDeviceDisplayName = (): string => {
  const clientConfig = useClientConfig();
  return useMemo(() => getDeviceDisplayName(clientDisplayName(clientConfig)), [clientConfig]);
};
