/* eslint-disable import/first */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { enableMapSet } from 'immer';
import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import { configClass, varsClass } from 'folds';

enableMapSet();

import './index.css';
import './app/utils/patchMatrixRTCSession';
import { configureSdkLogging, readSdkLogLevel } from './client/sdkLogging';

// Cap matrix-js-sdk (and relayed Rust crypto) console output. Imports are hoisted,
// so this runs after the whole module graph loaded, which is still before any
// client exists (initMatrix and the auth pages create them on demand).
// `localStorage.dirac_log_level` overrides the default; see sdkLogging.
configureSdkLogging(readSdkLogLevel(import.meta.env.DEV ? 'info' : 'warn'));

import { trimTrailingSlash } from './app/utils/common';
import { nativeHostAvailable } from './backend/tauriTransport';
import { handleAndroidBack } from './app/pages/client/androidBack';
import App from './app/pages/App';

// import i18n (needs to be bundled ;))
import './app/i18n';
import { AppErrorBoundary } from './app/components/error-boundary';

document.body.classList.add(configClass, varsClass);
if (/Android/i.test(window.navigator.userAgent)) {
  document.body.dataset.platform = 'android';
}
// A page restored from the back-forward cache holds what the app knew when
// it was left: signed out, when single sign-on went back to the sign-in
// page it started from. It starts again instead.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
// The activity asks the page to handle each committed system Back.
(window as Window & { __diracHandleBack?: () => boolean }).__diracHandleBack = handleAndroidBack;

// Register Service Worker. The desktop and mobile apps have none: their
// backend serves media through a protocol of its own.
if ('serviceWorker' in navigator && !nativeHostAvailable()) {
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

mountApp();
