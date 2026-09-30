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
import App from './app/pages/App';

// import i18n (needs to be bundled ;))
import './app/i18n';
import { syncSessionToSW } from './sw-session';
import { getFallbackMediaSession } from './app/state/sessions';
import { AppErrorBoundary } from './app/components/error-boundary';

document.body.classList.add(configClass, varsClass);
if (/Android/i.test(window.navigator.userAgent)) {
  document.body.dataset.platform = 'android';
}

// Register Service Worker
if ('serviceWorker' in navigator) {
  const swUrl =
    import.meta.env.MODE === 'production'
      ? `${trimTrailingSlash(import.meta.env.BASE_URL)}/sw.js`
      : `/dev-sw.js?dev-sw`;

  const sendSessionToSW = () => {
    syncSessionToSW(getFallbackMediaSession());
  };

  navigator.serviceWorker
    .register(swUrl)
    .then(sendSessionToSW)
    .catch(() => undefined);
  navigator.serviceWorker.ready.then(sendSessionToSW).catch(() => undefined);
  window.addEventListener('load', sendSessionToSW);
  window.addEventListener('online', sendSessionToSW);

  // When returning from background
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      sendSessionToSW();
    }
  });

  // When restored from bfcache (important on iOS)
  window.addEventListener('pageshow', sendSessionToSW);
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
