// The two columns of the settings, in layers on a phone, with a page that has
// what a swipe must leave alone.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { SettingsColumns } from '../src/app/features/preferences/SettingsColumns';
import { FullScreenView } from '../src/app/components/FullScreenView';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { useMobileNavOpenValue } from '../src/app/state/mobileNav';

const params = new URLSearchParams(location.search);
const mobile = params.get('mobile') !== 'false';
document.body.classList.add(configClass, varsClass);

function Settings({ close }: { close: () => void }) {
  const [activePage, setActivePage] = useState(params.has('direct') ? 0 : undefined);
  const [pageOpen, setPageOpen] = useState(activePage !== undefined);
  const selectPage = (page: number) => {
    setActivePage(page);
    setPageOpen(true);
  };
  const [nested, setNested] = useState(false);
  return (
    <div data-testid="frame" style={{ position: 'fixed', inset: 0, display: 'flex' }}>
      <SettingsColumns
        pageOpen={pageOpen}
        hasPage={activePage !== undefined}
        onPageOpenChange={setPageOpen}
        menu={
          <div data-testid="menu" style={{ height: '100%', width: '100%' }}>
            <button onClick={close}>Close settings</button>
            <button onClick={() => selectPage(0)}>General</button>
            <button onClick={() => selectPage(1)}>Account</button>
          </div>
        }
      >
        {activePage !== undefined && (
          <div key={activePage} data-testid="page" style={{ height: '100%', overflowY: 'auto' }}>
            <button onClick={() => setPageOpen(false)}>Back to menu</button>
            <button onClick={() => setNested(true)}>Open nested</button>
            <div>Page {activePage}</div>
            <input aria-label="Draft" defaultValue="" />
            <input aria-label="Range" type="range" />
            <div data-no-swipe data-testid="opt-out" style={{ height: 40 }}>
              Custom control
            </div>
            <div data-testid="horizontal" style={{ overflowX: 'auto' }}>
              <div style={{ width: 1000, height: 40 }}>Horizontal content</div>
            </div>
            <div style={{ height: 1800 }}>Scrollable content</div>
          </div>
        )}
      </SettingsColumns>
      {nested && (
        <FullScreenView
          scope="test-settings-child"
          title="Nested"
          requestClose={() => setNested(false)}
        >
          <input aria-label="Nested field" />
        </FullScreenView>
      )}
      <output data-testid="page-state" hidden>
        {pageOpen ? 'page' : 'menu'}
      </output>
    </div>
  );
}

function Harness() {
  const [open, setOpen] = useState(false);
  const navOpen = useMobileNavOpenValue();
  return (
    <>
      <button onClick={() => setOpen(true)}>Open settings</button>
      <output data-testid="main-nav-state">{navOpen ? 'open' : 'closed'}</output>
      {open && <Settings close={() => setOpen(false)} />}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <ScreenSizeProvider value={mobile ? ScreenSize.Mobile : ScreenSize.Desktop}>
      <OverlayContainerProvider value={document.body}>
        <Harness />
      </OverlayContainerProvider>
    </ScreenSizeProvider>
  </Provider>
);
