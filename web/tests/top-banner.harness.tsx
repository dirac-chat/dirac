// The banners across the top of the app (`SyncStatus`) over the app's own
// layout, on a backend the suite (`top-banner.browser.mjs`) plays. `?screen=`
// is `phone` (the layered layout) or `wide` (one page in the root element, as
// on a tablet or a phone on its side), `?theme=` is `dark` or `light`.

import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import {
  Box,
  Header,
  Overlay,
  OverlayBackdrop,
  OverlayContainerProvider,
  Text,
  configClass,
  varsClass,
} from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { BelowTopBanner } from '../src/app/components/TopBanner';
import { OverlayCenter } from '../src/app/components/OverlayCenter';
import { IncomingCall, IncomingCalls } from '../src/app/features/call/IncomingCalls.css';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { SyncStatus } from '../src/app/pages/client/SyncStatus';
import { ModalFullScreen } from '../src/app/styles/Modal.css';
import { setServerConnection } from '../src/app/state/serverConnection';
import type { Session } from '../src/backend/protocol.gen';
import { MockBackend, MockBackendProvider } from './support/mockBackend';

const params = new URLSearchParams(window.location.search);
const phone = params.get('screen') !== 'wide';
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);

const running: Session = {
  userId: '@me:example.org',
  deviceId: 'MOCKDEVICE',
  homeserver: 'https://matrix.example.org',
  sync: 'running',
  refused: false,
  roomListLoaded: true,
  recovery: 'enabled',
  verified: true,
  verificationError: false,
  verificationChecking: false,
  identityReplaced: false,
  identityDamaged: false,
  identityMissing: false,
};
const backend = new MockBackend({ account: '@me:example.org' });
const session = backend.value('session', {}, running);

let show: (what: 'call' | 'modal' | undefined) => void = () => undefined;
const api = {
  mounts: 0,
  session: (change: Partial<Session>) => session.set({ ...running, ...change }),
  serverLost: (lost: boolean) => setServerConnection(lost ? 'lost' : 'open'),
  show: (what: 'call' | 'modal' | undefined) => show(what),
};
declare global {
  interface Window {
    topBanner: typeof api;
  }
}
window.topBanner = api;

function Page() {
  useEffect(() => {
    api.mounts += 1;
  }, []);
  return (
    <Box grow="Yes" direction="Column">
      <Header size="600" variant="Surface" data-testid="room-header">
        <Text size="H3">Breakwater</Text>
      </Header>
      <Box grow="Yes" data-testid="room-body" />
      <Text data-testid="room-end">The end of the page</Text>
    </Box>
  );
}

function Harness() {
  const [shown, setShown] = useState<'call' | 'modal'>();
  show = setShown;
  return (
    <>
      <SyncStatus />
      <BelowTopBanner>
        {phone ? (
          <ClientLayout nav={<span>Rail</span>}>
            <Page />
          </ClientLayout>
        ) : (
          <Page />
        )}
        {shown === 'call' && (
          <div className={IncomingCalls}>
            <div className={IncomingCall} data-testid="call">
              <Text>Incoming call</Text>
            </div>
          </div>
        )}
        {shown === 'modal' && (
          <Overlay open backdrop={<OverlayBackdrop />}>
            <OverlayCenter>
              <Box direction="Column" className={ModalFullScreen}>
                <Text data-testid="modal-title">A page over the app</Text>
              </Box>
            </OverlayCenter>
          </Overlay>
        )}
      </BelowTopBanner>
    </>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <MockBackendProvider backend={backend}>
    <Provider>
      <OverlayContainerProvider value={document.getElementById('portalContainer') ?? undefined}>
        <MemoryRouter initialEntries={['/home/test-room']}>
          <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Tablet}>
            <Harness />
          </ScreenSizeProvider>
        </MemoryRouter>
      </OverlayContainerProvider>
    </Provider>
  </MockBackendProvider>
);
