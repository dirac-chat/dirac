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

import { trimTrailingSlash } from './app/utils/common';
import App from './app/pages/App';

// import i18n (needs to be bundled ;))
import './app/i18n';
import { syncSessionToSW } from './sw-session';
import { getFallbackMediaSession } from './app/state/sessions';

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

  navigator.serviceWorker.register(swUrl).then(sendSessionToSW).catch(() => undefined);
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
  root.render(<App />);
};

mountApp();
