// What opens the licenses, as a row of the settings does, over the whole
// client. The suite makes the page the apps' window by giving it Tauri's
// internals before it loads.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { DarkTheme, LightTheme } from '../src/app/hooks/useTheme';
import { useLicenses } from '../src/app/components/licenses-view';

const params = new URLSearchParams(window.location.search);
document.body.classList.add(configClass, varsClass);
document.documentElement.classList.add(params.has('dark') ? DarkTheme.id : LightTheme.id);

function Settings({ close }: { close: () => void }) {
  const licenses = useLicenses();
  return (
    <section aria-label="Settings">
      <button type="button" onClick={close}>
        Close settings
      </button>
      <button type="button" onClick={licenses.open}>
        All licenses
      </button>
      {licenses.view}
    </section>
  );
}

function Client() {
  const [settings, setSettings] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setSettings(true)}>
        Open settings
      </button>
      <output data-testid="settings">{settings ? 'open' : 'closed'}</output>
      {settings && <Settings close={() => setSettings(false)} />}
    </>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <ScreenSizeProvider value={params.has('phone') ? ScreenSize.Mobile : ScreenSize.Desktop}>
    <Client />
  </ScreenSizeProvider>
);
