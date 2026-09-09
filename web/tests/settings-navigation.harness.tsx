import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { configClass, varsClass, OverlayContainerProvider } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { SettingsPageRoot } from '../src/app/components/page/SettingsPageRoot';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { FullScreenView } from '../src/app/components/FullScreenView';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { useSettingsNavigation } from '../src/app/hooks/useSettingsNavigation';
import { useMobileNavOpenValue } from '../src/app/state/mobileNav';

const params = new URLSearchParams(location.search);
const mobile = params.get('mobile') !== 'false';
document.body.classList.add(configClass, varsClass);

function Settings({ close }: { close: () => void }) {
  const { activePage, pageOpen, setPageOpen, selectPage, handlePageRequestClose } =
    useSettingsNavigation({
      initialPage: params.has('direct') ? 0 : undefined,
      defaultPage: 0,
      mobile,
      scope: 'test-settings',
      requestClose: close,
    });
  const [nested, setNested] = useState(false);
  return (
    <SettingsModal requestClose={close}>
      <SettingsPageRoot
        pageOpen={pageOpen}
        hasPage={activePage !== undefined}
        onPageOpenChange={setPageOpen}
        nav={
          <div data-testid="menu" style={{ height: '100%' }}>
            <button onClick={close}>Close settings</button>
            <button onClick={() => selectPage(0)}>General</button>
            <button onClick={() => selectPage(1)}>Account</button>
          </div>
        }
      >
        {activePage !== undefined && (
          <div key={activePage} data-testid="page" style={{ height: '100%', overflowY: 'auto' }}>
            <button onClick={handlePageRequestClose}>Back to menu</button>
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
      </SettingsPageRoot>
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
    </SettingsModal>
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
