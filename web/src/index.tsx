/* eslint-disable import/first, import/order */
// First: it copies what the app stores from the first change on.
import { backendRuns, listsRunOn } from './app/host/ways';
import { whenStorageIsWhole } from './app/state/storageCopy';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { configClass, varsClass } from 'folds';

import { trimTrailingSlash } from './app/utils/common';
import { revalidateRestoredSso } from './app/pages/auth/authHistory';
import { handleAndroidBack } from './app/pages/client/androidBack';
import App from './app/pages/App';

import { AppErrorBoundary } from './app/components/error-boundary';
import { setUpdateReload, startWebUpdateChecks } from './app/state/webUpdate';
import { carryOverAndReload, followUpdate, restoreCarriedOver } from './app/state/updateCarry';
import { installTouchFocusGuard } from './app/utils/touchFocusGuard';
import './app/utils/pointerInput';
import { holdSendsNoMenu, openMenusOnHold } from './app/utils/touchHoldMenu';
import { openMenusUnderPointer } from './app/utils/menuUnderPointer';
import { keepPageInPlace } from './app/utils/pageStaysPut';
import { onTouchWebKit } from './app/utils/user-agent';

document.body.classList.add(configClass, varsClass);
if (/Android/i.test(window.navigator.userAgent)) {
  document.body.dataset.platform = 'android';
}
if (listsRunOn()) document.body.dataset.listsRunOn = '';
if (holdSendsNoMenu()) openMenusOnHold();
openMenusUnderPointer();
if (onTouchWebKit()) keepPageInPlace();
window.addEventListener('pageshow', revalidateRestoredSso);
// The activity asks the page to handle each committed system Back.
(window as Window & { __diracHandleBack?: () => boolean }).__diracHandleBack = handleAndroidBack;

// A page from a site checks it for a newer build; the apps' pages come with them.
if (backendRuns() !== 'app') startWebUpdateChecks();
// An update's reload keeps the drafts and files.
setUpdateReload(() => carryOverAndReload(), followUpdate);

// Register Service Worker. The desktop and mobile apps have none: their
// backend serves media through a protocol of its own. Neither has a page a
// Dirac server serves: the server serves media itself, to this browser's
// session, and the page never holds a token.
if ('serviceWorker' in navigator && backendRuns() === 'page') {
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
  // What the page before left for this one can be taken once. Not sooner: a
  // start that finds its storage incomplete loads the page again instead of
  // mounting the app, and that page would find nothing.
  restoreCarriedOver();

  const rootContainer = document.getElementById('root');

  if (rootContainer === null) {
    console.error('Root container element not found!');
    return;
  }

  installTouchFocusGuard();
  const root = createRoot(rootContainer);
  root.render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
};

whenStorageIsWhole(mountApp);
