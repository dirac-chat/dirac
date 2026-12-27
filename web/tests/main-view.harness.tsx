// The whole signed-in app on the mock backend: its real router, layout, room
// list, timeline and composer, with a small invented world behind them
// (`support/world.ts`). The address after the `#` is the app's own, so a
// suite opens a room or a message as a link to it does.

import React, { useEffect, useState } from 'react';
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
import { setBridgeFault } from '../src/backend/bridgeHealth';
import { BackendProvider } from '../src/backend/hooks';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { AppErrorBoundary } from '../src/app/components/error-boundary';
import { BelowTopBanner } from '../src/app/components/TopBanner';
import { ClientConfig, ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { useCompositionEndTracking } from '../src/app/hooks/useComposingCheck';
import { ScreenSizeProvider, useScreenSize } from '../src/app/hooks/useScreenSize';
import { createRouter } from '../src/app/pages/Router';
import { BridgeStatus } from '../src/app/pages/client/SyncStatus';
import { queryClient } from '../src/app/state/queryClient';
import { carryOverAndReload, restoreCarriedOver } from '../src/app/state/updateCarry';
import { installTouchFocusGuard } from '../src/app/utils/touchFocusGuard';
import { openMenusUnderPointer } from '../src/app/utils/menuUnderPointer';
import { shareText } from './support/composerFixtures';
import { exposeMockBackend } from './support/mockBackend';
import { CallControl, CallWorld, callControlOf } from './support/callWorld';
import { ME, World, WorldControl, controlOf } from './support/world';

declare global {
  interface Window {
    world: WorldControl;
    /** Takes an update, as its button does. */
    takeUpdate: () => void;
    calls: CallControl;
    /** Hands a room what another app shared to it: words, and files named so. */
    share: (roomId: string, text: string, files?: string[]) => void;
    /** The app's way to its backend stopped answering, or answers again. */
    bridgeFault: typeof setBridgeFault;
  }
}

const config: ClientConfig = {
  homeserverList: ['example.org'],
  hashRouter: { enabled: true, basename: '/' },
};

const world = new World(window.worldStart);
exposeMockBackend(world.backend);
window.world = controlOf(world);
window.bridgeFault = setBridgeFault;
window.takeUpdate = () => carryOverAndReload();
// As the app does as it starts, before it mounts.
restoreCarriedOver();
// `?calls` gives the homeserver a call server and the world a voice room;
// `?calls=none` the room alone, and with `?calls=unreachable` nobody can say.
window.calls = callControlOf(
  new CallWorld(world, new URLSearchParams(window.location.search).get('calls'))
);
window.share = (roomId, text, files = []) =>
  shareText(
    ME,
    roomId,
    text,
    files.map((name) => new File([`What ${name} says`], name, { type: 'text/plain' }))
  );
// What a suite changes before the app starts, on every load of the page.
window.worldAtStart?.forEach(([method, ...given]) => {
  (window.world[method] as (...all: unknown[]) => unknown)(...given);
});

function MainView() {
  const screenSize = useScreenSize();
  useCompositionEndTracking();
  // Made once, as in the app: at another width the same pages stay.
  const [router] = useState(() => createRouter(config, screenSize, world.backend.app));
  useEffect(() => () => router.dispose(), [router]);
  const portal = document.getElementById('portalContainer') ?? undefined;
  return (
    <TooltipContainerProvider value={portal}>
      <PopOutContainerProvider value={portal}>
        <OverlayContainerProvider value={portal}>
          <ScreenSizeProvider value={screenSize}>
            <ClientConfigProvider value={config}>
              <QueryClientProvider client={queryClient}>
                <JotaiProvider store={getDefaultStore()}>
                  <BridgeStatus />
                  <BelowTopBanner>
                    <AppBackendProvider value={world.backend.app}>
                      <BackendProvider replica={world.backend.replica}>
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
installTouchFocusGuard();
openMenusUnderPointer();
const root = createRoot(document.getElementById('root')!);
// The app makes its router once the backend's list of accounts is there.
const { accounts } = world.backend.app;
let mounted = false;
const mount = () => {
  if (mounted || accounts.all().length === 0) return;
  mounted = true;
  root.render(
    <AppErrorBoundary>
      <MainView />
    </AppErrorBoundary>
  );
};
accounts.subscribe(mount);
mount();
