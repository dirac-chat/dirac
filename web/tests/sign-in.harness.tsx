// The whole app with nobody, or somebody, signed in, on homeservers the mock
// backend plays (`support/signInWorld.ts`): its real router, sign-in pages,
// Add Account over the client, and the client itself once somebody is in.
// The suites open it at the app's own address (`support/signIn.mjs`), so
// that single sign-on comes back to it as it does to the app.

import './support/startStorage';
import React, { useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider as JotaiProvider, getDefaultStore } from 'jotai';
import { RouterProvider } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  OverlayContainerProvider,
  PopOutContainerProvider,
  TooltipContainerProvider,
  configClass,
  varsClass,
} from 'folds';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import { BackendProvider } from '../src/backend/hooks';
import { AlreadySignedInNotice } from '../src/app/components/AlreadySignedInNotice';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { AppErrorBoundary } from '../src/app/components/error-boundary';
import { BelowTopBanner } from '../src/app/components/TopBanner';
import { ClientConfig, ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { useCompositionEndTracking } from '../src/app/hooks/useComposingCheck';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { createRouter } from '../src/app/pages/Router';
import { revalidateRestoredSso } from '../src/app/pages/auth/authHistory';
import { queryClient } from '../src/app/state/queryClient';
import { installTouchFocusGuard } from '../src/app/utils/touchFocusGuard';
import { exposeMockBackend } from './support/mockBackend';
import { SignInControl, SignInStart, SignInWorld, signInControlOf } from './support/signInWorld';

declare global {
  interface Window {
    signIn: SignInControl;
    signInStart?: SignInStart;
  }
}

const start = window.signInStart ?? {};
const config: ClientConfig = {
  homeserverList: start.list ?? ['example.org', 'other.example'],
  defaultHomeserver: 0,
  allowCustomHomeservers: start.others ?? true,
  hashRouter: { enabled: true, basename: '/' },
};

const signIn = new SignInWorld(start);
const { backend } = signIn;
backend.app.capabilities = start.capabilities ?? [];
exposeMockBackend(backend);
window.signIn = signInControlOf(signIn);

function SignIn() {
  const screenSize = useScreenSize();
  useCompositionEndTracking();
  const router = useMemo(() => createRouter(config, screenSize, backend.app), [screenSize]);
  const portal = document.getElementById('portalContainer') ?? undefined;
  return (
    <TooltipContainerProvider value={portal}>
      <PopOutContainerProvider value={portal}>
        <OverlayContainerProvider value={portal}>
          <ScreenSizeProvider value={screenSize}>
            <ClientConfigProvider value={config}>
              <QueryClientProvider client={queryClient}>
                <JotaiProvider store={getDefaultStore()}>
                  <BelowTopBanner>
                    <AppBackendProvider value={backend.app}>
                      <BackendProvider replica={backend.replica}>
                        <AlreadySignedInNotice />
                        <RouterProvider router={router} />
                      </BackendProvider>
                    </AppBackendProvider>
                  </BelowTopBanner>
                </JotaiProvider>
              </QueryClientProvider>
            </ClientConfigProvider>
          </ScreenSizeProvider>
        </OverlayContainerProvider>
      </PopOutContainerProvider>
    </TooltipContainerProvider>
  );
}

document.body.classList.add(configClass, varsClass);
window.addEventListener('pageshow', revalidateRestoredSso);
installTouchFocusGuard();
const root = createRoot(document.getElementById('root')!);
// The app makes its router once the backend's list of accounts is there.
const { accounts } = backend.app;
let mounted = false;
const mount = () => {
  if (mounted || accounts.status !== 'ready') return;
  mounted = true;
  root.render(
    <AppErrorBoundary>
      <SignIn />
    </AppErrorBoundary>
  );
};
accounts.subscribe(mount);
mount();
