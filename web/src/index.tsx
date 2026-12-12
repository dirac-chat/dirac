/* eslint-disable import/first, import/order */
// First: it copies what the app stores from the first change on.
import { whenStorageIsWhole } from './app/state/storageCopy';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { enableMapSet } from 'immer';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import { configClass, varsClass } from 'folds';

enableMapSet();

import './index.css';
import './colors.css';
import { trimTrailingSlash } from './app/utils/common';
import { nativeHostAvailable } from './backend/tauriTransport';
import { serverHostAvailable } from './backend/serverHost';
import { revalidateRestoredSso } from './app/pages/auth/authHistory';
import { handleAndroidBack } from './app/pages/client/androidBack';
import App from './app/pages/App';

// import i18n (needs to be bundled ;))
import './app/i18n';
import { AppErrorBoundary } from './app/components/error-boundary';
import { setUpdateReload, startWebUpdateChecks } from './app/state/webUpdate';
import { carryOverAndReload, restoreCarriedOver } from './app/state/updateCarry';

document.body.classList.add(configClass, varsClass);
if (/Android/i.test(window.navigator.userAgent)) {
  document.body.dataset.platform = 'android';
}
window.addEventListener('pageshow', revalidateRestoredSso);
// The activity asks the page to handle each committed system Back.
(window as Window & { __diracHandleBack?: () => boolean }).__diracHandleBack = handleAndroidBack;

if (!nativeHostAvailable()) startWebUpdateChecks();
// An update's reload keeps the drafts; the reload that just happened may have left some.
setUpdateReload(carryOverAndReload);
restoreCarriedOver();

// Register Service Worker. The desktop and mobile apps have none: their
// backend serves media through a protocol of its own. Neither has a page a
// Dirac server serves: the server serves media itself, to this browser's
// session, and the page never holds a token.
if ('serviceWorker' in navigator && !nativeHostAvailable() && !serverHostAvailable()) {
  const production = import.meta.env.MODE === 'production';
  const swUrl = production
    ? `${trimTrailingSlash(import.meta.env.BASE_URL)}/sw.js`
    : `/dev-sw.js?dev-sw`;

  // The worker adds the access token to media requests. It gets the token
  // from the backend, not from this page. The build bundles it into a
  // classic script; the dev server serves it as a module.
  navigator.serviceWorker
    .register(swUrl, production ? undefined : { type: 'module' })
    .catch(() => undefined);
  // After a hard reload the page starts without the worker in control. The
  // worker takes it over when asked, so media keeps loading.
  navigator.serviceWorker.ready
    .then((registration) => {
      if (!navigator.serviceWorker.controller) registration.active?.postMessage({ type: 'claim' });
    })
    .catch(() => undefined);
}

const mountApp = () => {
  const rootContainer = document.getElementById('root');

  if (rootContainer === null) {
    console.error('Root container element not found!');
    return;
  }

  const root = createRoot(rootContainer);
  root.render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
};

whenStorageIsWhole(mountApp);
