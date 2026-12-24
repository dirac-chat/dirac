import React, { Suspense, useEffect, useLayoutEffect, useMemo } from 'react';
import { Provider as JotaiProvider, getDefaultStore } from 'jotai';
import { OverlayContainerProvider, PopOutContainerProvider, TooltipContainerProvider } from 'folds';
import { RouterProvider } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { loadSignedIn, loadSignedInAhead } from './signedIn';

const ReactQueryDevtools = import.meta.env.DEV
  ? React.lazy(() =>
      import('@tanstack/react-query-devtools').then((m) => ({ default: m.ReactQueryDevtools }))
    )
  : null;

import { ClientConfigLoader } from '../components/ClientConfigLoader';
import { ClientConfig, ClientConfigProvider, clientDisplayName } from '../hooks/useClientConfig';
import { BackendLoadError, ConfigConfigError, ConfigConfigLoading } from './ConfigConfig';
import { BridgeStatus } from './client/SyncStatus';
import { BelowTopBanner } from '../components/TopBanner';
import { BackendLoader } from '../components/BackendLoader';
import { AppBackend, BackendStartError, loggedInAccounts } from '../state/backend';
import { FeatureCheck } from './FeatureCheck';
import { createRouter } from './Router';
import { ScreenSize, ScreenSizeProvider, useScreenSize } from '../hooks/useScreenSize';
import { useCompositionEndTracking } from '../hooks/useComposingCheck';
import { BrowserHttpsQuestion } from '../components/BrowserHttpsQuestion';
import { DesktopExternalLinkManager } from '../components/DesktopExternalLinkManager';
import { DesktopUpdateInstall } from '../components/DesktopUpdateInstall';
import { MeteredConnectionBinder } from '../state/hooks/meteredConnection';
import { PWAInstallRenderer } from '../components/pwa-install';
import { mobileOrTablet } from '../utils/user-agent';
import { linkSettings } from '../state/preferences/link';
import { queryClient } from '../state/queryClient';
import { clearRoomInputDrafts } from '../state/room/roomInputDrafts';

function ClientDisplayNameSync({ clientConfig }: { clientConfig: ClientConfig }) {
  const displayName = clientDisplayName(clientConfig);

  useEffect(() => {
    document.title = displayName;
  }, [displayName]);

  return null;
}

/** How long the sign-in page is left alone before the rest of the app loads. */
const SIGNED_IN_AHEAD_MS = 300;

/** The start waits for the signed-in client where an account is signed in. */
const clientOfAccounts = (backend: AppBackend): Promise<void> | undefined =>
  loggedInAccounts(backend.accounts.all()).length > 0
    ? loadSignedIn()?.catch((error: unknown) => {
        throw new BackendStartError('notLoaded', String(error));
      })
    : undefined;

type AppRouterProps = {
  clientConfig: ClientConfig;
  screenSize: ScreenSize;
  backend: AppBackend;
};
function AppRouter({ clientConfig, screenSize, backend }: AppRouterProps) {
  const router = useMemo(
    () => createRouter(clientConfig, screenSize, backend),
    [clientConfig, screenSize, backend]
  );
  useEffect(() => () => router.dispose(), [router]);
  // Once the sign-in page shows, so that signing in finds the client loaded.
  useEffect(() => {
    const timer = window.setTimeout(loadSignedInAhead, SIGNED_IN_AHEAD_MS);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    const store = getDefaultStore();
    const accountIds = () => new Set(backend.accounts.all().map(({ account }) => account));
    let known = accountIds();
    return backend.accounts.subscribe(() => {
      const current = accountIds();
      known.forEach((account) => {
        if (!current.has(account)) clearRoomInputDrafts(store, account);
      });
      known = current;
    });
  }, [backend]);
  // Before anything is painted: the settings know the accounts from the start.
  useLayoutEffect(() => linkSettings(backend), [backend]);
  return <RouterProvider router={router} />;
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
                        <BrowserHttpsQuestion />
                        <DesktopUpdateInstall />
                        {/* Device-level, not session-level: the network is
                            metered or not regardless of who is logged in, so
                            the binder sits above the router with the other
                            app-wide managers and seeds the atom once. */}
                        <MeteredConnectionBinder />
                        <PWAInstallRenderer />
                        <BridgeStatus />
                        <BelowTopBanner>
                          <BackendLoader
                            fallback={(wait) => <ConfigConfigLoading wait={wait} />}
                            error={(err, retry) => <BackendLoadError error={err} retry={retry} />}
                            before={clientOfAccounts}
                          >
                            {(backend) => (
                              <AppRouter
                                clientConfig={clientConfig}
                                screenSize={screenSize}
                                backend={backend}
                              />
                            )}
                          </BackendLoader>
                        </BelowTopBanner>
                      </JotaiProvider>
                      {/* Devtools only load in dev; also hide the floating
                          panel on phones/tablets where it just covers the UI. */}
                      {import.meta.env.DEV && ReactQueryDevtools && !mobileOrTablet() && (
                        <Suspense fallback={null}>
                          <ReactQueryDevtools initialIsOpen={false} />
                        </Suspense>
                      )}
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
