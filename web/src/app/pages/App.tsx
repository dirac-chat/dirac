import React, { ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Provider as JotaiProvider, getDefaultStore } from 'jotai';
import { OverlayContainerProvider, PopOutContainerProvider, TooltipContainerProvider } from 'folds';
import { RouterProvider } from 'react-router-dom';
import { type AppBackend } from '../state/backend';
import { AppQuestions } from '../components/app-question';
import { BackendLoader } from '../components/BackendLoader';
import { BrowserHttpsQuestion } from '../components/BrowserHttpsQuestion';
import { ClientConfigLoader } from '../components/ClientConfigLoader';
import { DesktopExternalLinkManager } from '../components/DesktopExternalLinkManager';
import { FeatureErrorBoundary } from '../components/error-boundary';
import { PWAInstallRenderer } from '../components/pwa-install';
import { BelowTopBanner } from '../components/TopBanner';
import { OldSearchIndex } from '../features/message-search/OldSearchIndex';
import {
  type ClientConfig,
  ClientConfigProvider,
  clientDisplayName,
} from '../hooks/useClientConfig';
import { useCompositionEndTracking } from '../hooks/useComposingCheck';
import { ScreenSizeProvider, useScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { captureNoticeAtStart } from '../notifications/noticeAtStart';
import { MeteredConnectionBinder } from '../state/hooks/meteredConnection';
import { forgetGoneAccounts } from '../state/goneAccounts';
import { linkSettings } from '../state/preferences/link';
import { queryClient } from '../state/queryClient';
import { BackendLoadError, ConfigConfigLoading, StartWaitNotice } from './ConfigConfig';
import { ConfigConfigError } from './ConfigProblem';
import { FeatureCheck } from './FeatureCheck';
import { createRouter } from './Router';
import { captureSsoReturn } from './auth/ssoReturn';
import { BridgeStatus } from './client/SyncStatus';

/** The pages, once the backend runs. */
function Pages({ config, backend }: { config: ClientConfig; backend: AppBackend }) {
  const screenSize = useScreenSizeContext();
  // Made once: at another width the same pages stay as they are.
  const [router] = useState(() => {
    // What the address holds for the start alone is out of it before the
    // router keeps it.
    captureSsoReturn(config.hashRouter);
    captureNoticeAtStart();
    return createRouter(config, screenSize, backend);
  });
  useEffect(() => () => router.dispose(), [router]);

  useLayoutEffect(() => linkSettings(backend), [backend]);
  useEffect(() => forgetGoneAccounts(backend), [backend]);

  return (
    <>
      <FeatureErrorBoundary label="Search">
        <OldSearchIndex />
      </FeatureErrorBoundary>
      <RouterProvider router={router} />
    </>
  );
}

/** What the window does whatever it shows. */
function WindowFeatures() {
  useCompositionEndTracking();
  return (
    <>
      <MeteredConnectionBinder />
      <DesktopExternalLinkManager />
      <BrowserHttpsQuestion />
      <PWAInstallRenderer />
    </>
  );
}

/** Where dialogs, menus and tooltips are drawn: beside the page. */
function Surfaces({ children }: { children: ReactNode }) {
  const place = document.getElementById('portalContainer') ?? undefined;
  return (
    <TooltipContainerProvider value={place}>
      <PopOutContainerProvider value={place}>
        <OverlayContainerProvider value={place}>{children}</OverlayContainerProvider>
      </PopOutContainerProvider>
    </TooltipContainerProvider>
  );
}

function Configured({ config }: { config: ClientConfig }) {
  const name = clientDisplayName(config);
  useEffect(() => {
    document.title = name;
  }, [name]);
  return (
    <ClientConfigProvider value={config}>
      <FeatureErrorBoundary label="Window">
        <WindowFeatures />
      </FeatureErrorBoundary>
      <BackendLoader
        fallback={(wait) => <ConfigConfigLoading wait={wait} />}
        waiting={(wait) => <StartWaitNotice wait={wait} />}
        error={(error, retry) => <BackendLoadError error={error} retry={retry} />}
      >
        {(backend) => <Pages config={config} backend={backend} />}
      </BackendLoader>
    </ClientConfigProvider>
  );
}

export default function App() {
  return (
    <Surfaces>
      <ScreenSizeProvider value={useScreenSize()}>
        {/* The app's updates are asked about whatever else can start. */}
        <AppQuestions />
        <QueryClientProvider client={queryClient}>
          <JotaiProvider store={getDefaultStore()}>
            <BridgeStatus />
            <BelowTopBanner>
              <FeatureCheck>
                <ClientConfigLoader
                  fallback={() => <ConfigConfigLoading />}
                  error={(error, retry, ignore) => (
                    <ConfigConfigError error={error} retry={retry} ignore={ignore} />
                  )}
                >
                  {(config) => <Configured config={config} />}
                </ClientConfigLoader>
              </FeatureCheck>
            </BelowTopBanner>
          </JotaiProvider>
        </QueryClientProvider>
      </ScreenSizeProvider>
    </Surfaces>
  );
}
