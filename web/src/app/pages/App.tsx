import React, { useEffect } from 'react';
import { Provider as JotaiProvider, getDefaultStore } from 'jotai';
import { OverlayContainerProvider, PopOutContainerProvider, TooltipContainerProvider } from 'folds';
import { RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';

import { ClientConfigLoader } from '../components/ClientConfigLoader';
import { ClientConfig, ClientConfigProvider, clientDisplayName } from '../hooks/useClientConfig';
import { ConfigConfigError, ConfigConfigLoading } from './ConfigConfig';
import { FeatureCheck } from './FeatureCheck';
import { createRouter } from './Router';
import { ScreenSizeProvider, useScreenSize } from '../hooks/useScreenSize';
import { useCompositionEndTracking } from '../hooks/useComposingCheck';
import { DesktopExternalLinkManager } from '../components/DesktopExternalLinkManager';
import { MeteredConnectionBinder } from '../state/hooks/meteredConnection';
import { PWAInstallRenderer } from '../components/pwa-install';
import { mobileOrTablet } from '../utils/user-agent';

const queryClient = new QueryClient();

function ClientDisplayNameSync({ clientConfig }: { clientConfig: ClientConfig }) {
  const displayName = clientDisplayName(clientConfig);

  useEffect(() => {
    document.title = displayName;
  }, [displayName]);

  return null;
}

function App() {
  const screenSize = useScreenSize();
  useCompositionEndTracking();

  const portalContainer = document.getElementById('portalContainer') ?? undefined;

  return (
    <TooltipContainerProvider value={portalContainer}>
      <PopOutContainerProvider value={portalContainer}>
        <OverlayContainerProvider value={portalContainer}>
          <ScreenSizeProvider value={screenSize}>
            <FeatureCheck>
              <ClientConfigLoader
                fallback={() => <ConfigConfigLoading />}
                error={(err, retry, ignore) => (
                  <ConfigConfigError error={err} retry={retry} ignore={ignore} />
                )}
              >
                {(clientConfig) => (
                  <ClientConfigProvider value={clientConfig}>
                    <ClientDisplayNameSync clientConfig={clientConfig} />
                    <QueryClientProvider client={queryClient}>
                      {/* Explicitly the default store: several non-component
                          call sites (useTypingStatusUpdater's connection gate,
                          useImageCompression's cancelUploadFor) reach atoms via
                          getDefaultStore(), and a store-less Provider would
                          give components a different, private store. */}
                      <JotaiProvider store={getDefaultStore()}>
                        <DesktopExternalLinkManager />
                        {/* Device-level, not session-level: the network is
                            metered or not regardless of who is logged in, so
                            the binder sits above the router with the other
                            app-wide managers and seeds the atom once. */}
                        <MeteredConnectionBinder />
                        <PWAInstallRenderer />
                        <RouterProvider router={createRouter(clientConfig, screenSize)} />
                      </JotaiProvider>
                      {/* Devtools self-disable in prod; also hide the floating
                          panel on phones/tablets where it just covers the UI. */}
                      {!mobileOrTablet() && <ReactQueryDevtools initialIsOpen={false} />}
                    </QueryClientProvider>
                  </ClientConfigProvider>
                )}
              </ClientConfigLoader>
            </FeatureCheck>
          </ScreenSizeProvider>
        </OverlayContainerProvider>
      </PopOutContainerProvider>
    </TooltipContainerProvider>
  );
}

export default App;
