import React from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { ClientLayout } from '../src/app/pages/client/ClientLayout';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { useMobileNavOpen } from '../src/app/state/mobileNav';
import { HOME_PATH } from '../src/app/pages/paths';
import { MockBackend, MockBackendProvider } from './support/mockBackend';

document.body.classList.add(configClass, varsClass);

const backend = new MockBackend({ account: '@me:example.org' });
backend.keyed('rooms', {}, []);

function Harness() {
  const [open, setOpen] = useMobileNavOpen();
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open navigation
      </button>
      <button type="button" onClick={() => navigate(HOME_PATH)}>
        Home
      </button>
      <output data-testid="nav-state">{open ? 'open' : 'closed'}</output>
      <div style={{ height: 600 }}>
        <ClientLayout nav={<span>Navigation</span>}>
          <span>Room content</span>
        </ClientLayout>
      </div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <MemoryRouter initialEntries={['/home/test-room']}>
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <MockBackendProvider backend={backend}>
          <Harness />
        </MockBackendProvider>
      </ScreenSizeProvider>
    </MemoryRouter>
  </Provider>
);
