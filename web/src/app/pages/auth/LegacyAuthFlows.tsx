import React, { ReactNode, useCallback, useEffect } from 'react';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { AutoDiscoveryAction, autoDiscovery } from '../../cs-api';
import { SpecVersionsLoader } from '../../components/SpecVersionsLoader';
import { SpecVersionsProvider } from '../../hooks/useSpecVersions';
import { AutoDiscoveryInfoProvider } from '../../hooks/useAutoDiscoveryInfo';
import { AuthFlowsLoader } from '../../components/AuthFlowsLoader';
import { AuthFlowsProvider } from '../../hooks/useAuthFlows';
import { useAuthServer } from '../../hooks/useAuthServer';
import { AuthLayoutError, AuthLayoutLoading } from './AuthLayout';

/**
 * Looks the picked homeserver up without the backend, for the registration
 * and password reset pages, which have not moved to it yet.
 */
export function LegacyAuthFlows({ children }: { children: ReactNode }) {
  const server = useAuthServer();

  const [discoveryState, discoverServer] = useAsyncCallback(
    useCallback(async (serverName: string) => autoDiscovery(fetch, serverName), [])
  );

  useEffect(() => {
    discoverServer(server);
  }, [discoverServer, server]);

  const [autoDiscoveryError, autoDiscoveryInfo] =
    discoveryState.status === AsyncStatus.Success ? discoveryState.data : [];

  return (
    <>
      {discoveryState.status === AsyncStatus.Loading && (
        <AuthLayoutLoading message="Looking for homeserver..." />
      )}
      {discoveryState.status === AsyncStatus.Error && (
        <AuthLayoutError message="Failed to find homeserver." />
      )}
      {autoDiscoveryError?.action === AutoDiscoveryAction.FAIL_PROMPT && (
        <AuthLayoutError
          message={`Failed to connect. Homeserver configuration found with ${autoDiscoveryError.host} appears unusable.`}
        />
      )}
      {autoDiscoveryError?.action === AutoDiscoveryAction.FAIL_ERROR && (
        <AuthLayoutError message="Failed to connect. Homeserver configuration base_url appears invalid." />
      )}
      {autoDiscoveryInfo && (
        <AutoDiscoveryInfoProvider value={autoDiscoveryInfo}>
          <SpecVersionsLoader
            baseUrl={autoDiscoveryInfo['m.homeserver'].base_url}
            fallback={() => (
              <AuthLayoutLoading
                message={`Connecting to ${autoDiscoveryInfo['m.homeserver'].base_url}`}
              />
            )}
            error={() => (
              <AuthLayoutError message="Failed to connect. Either homeserver is unavailable at this moment or does not exist." />
            )}
          >
            {(specVersions) => (
              <SpecVersionsProvider value={specVersions}>
                <AuthFlowsLoader
                  fallback={() => <AuthLayoutLoading message="Loading authentication flow..." />}
                  error={() => (
                    <AuthLayoutError message="Failed to get authentication flow information." />
                  )}
                >
                  {(authFlows) => (
                    <AuthFlowsProvider value={authFlows}>{children}</AuthFlowsProvider>
                  )}
                </AuthFlowsLoader>
              </SpecVersionsProvider>
            )}
          </SpecVersionsLoader>
        </AutoDiscoveryInfoProvider>
      )}
    </>
  );
}
