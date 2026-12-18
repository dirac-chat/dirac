import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter, useLocation, useNavigate } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { LightTheme } from '../src/app/hooks/useTheme';
import { AttachmentViewerOverlay } from '../src/app/components/attachment-viewer';
import { SettingsModal } from '../src/app/components/SettingsModal';
import { LazyPartBoundary, lazyPart } from '../src/app/components/lazy-part';

document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(LightTheme.id);

// The suite holds or fails these chunks' requests.
const Viewer = lazyPart<{ requestClose: () => void }>(() =>
  import('./support/lazyFrameViewer').then((module) => module.LazyFrameViewer)
);
const SettingsContent = lazyPart<{ requestClose: () => void }>(() =>
  import('./support/lazyFrameSettings').then((module) => module.LazyFrameSettings)
);

/** A phone's room with a picture viewer and the settings, as the app opens them. */
function Room() {
  const navigate = useNavigate();
  const location = useLocation();
  const [viewer, setViewer] = useState(false);
  const [settings, setSettings] = useState(false);
  const [viewerCloses, setViewerCloses] = useState(0);
  const [settingsCloses, setSettingsCloses] = useState(0);
  const closeViewer = () => {
    setViewerCloses((n) => n + 1);
    setViewer(false);
  };
  const closeSettings = () => {
    setSettingsCloses((n) => n + 1);
    setSettings(false);
  };
  return (
    <section>
      <button type="button" onClick={() => navigate({ search: '?room=1' })}>
        Go to room
      </button>
      <button type="button" onClick={() => setViewer(true)}>
        Open viewer
      </button>
      <button type="button" onClick={() => setSettings(true)}>
        Open settings
      </button>
      <output data-testid="route">{location.search || 'start'}</output>
      <output data-testid="viewer">{viewer ? 'open' : 'closed'}</output>
      <output data-testid="viewer-closes">{viewerCloses}</output>
      <output data-testid="settings">{settings ? 'open' : 'closed'}</output>
      <output data-testid="settings-closes">{settingsCloses}</output>
      {viewer && (
        <AttachmentViewerOverlay open requestClose={closeViewer}>
          <LazyPartBoundary label="The test viewer" onFailed={closeViewer}>
            <Viewer requestClose={closeViewer} />
          </LazyPartBoundary>
        </AttachmentViewerOverlay>
      )}
      {settings && (
        <SettingsModal requestClose={closeSettings}>
          <SettingsContent requestClose={closeSettings} />
        </SettingsModal>
      )}
    </section>
  );
}

const router = createBrowserRouter([{ path: '*', element: <Room /> }]);

createRoot(document.getElementById('root')!).render(
  <ScreenSizeProvider value={ScreenSize.Mobile}>
    <RouterProvider router={router} />
  </ScreenSizeProvider>
);
