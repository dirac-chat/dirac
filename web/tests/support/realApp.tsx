// Starts the app itself (`src/app/pages/App`, unchanged) on a mock backend,
// for any harness page: with its start, its sign-in, its router and all its
// pages, at the address after the page's `#`. The page brings the world
// behind it: a `MockBackend` that answers what the app asks for.
//
// Only the web transport is played (`mockTransport.ts`), which the harness
// build (`harnessBuild.mjs`) puts in its place; a dev server does not.

import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../../src/index.css';
import '../../src/colors.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { configClass, varsClass } from 'folds';
import type { BackendClaim, WebTransportOptions } from '../../src/backend/webTransport.app';
import type { ClientConfig } from '../../src/app/hooks/useClientConfig';
import { keepSettings } from './keptSettings';
import { MockBackend, exposeMockBackend } from './mockBackend';
import { playTransport } from './mockTransport';

export type RealAppOptions = {
  /** What `/config.json` says; the address is always read after the `#`. */
  config?: ClientConfig;
  /** Fails or holds the start, as a browser that cannot run the backend. */
  claim?: () => Promise<BackendClaim>;
  /** Given what each start listens to. */
  started?: (listening: WebTransportOptions) => void;
};

export const startRealApp = async (
  backend: MockBackend,
  { config, claim, started }: RealAppOptions = {}
): Promise<void> => {
  const served: ClientConfig = { ...config, hashRouter: { enabled: true, basename: '/' } };
  const { fetch } = window;
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, window.location.href).pathname === '/config.json') {
      return Promise.resolve(Response.json(served));
    }
    return fetch(input, init);
  };
  exposeMockBackend(backend);
  // The settings follow each account.
  if (!backend.fixture('settings', {})) {
    const listed = backend.fixture('accounts', {}, null)?.all() ?? [];
    const ids = listed.map(({ account }) => account);
    keepSettings(backend, [...new Set([backend.account, ...ids])]);
  }
  playTransport({ connect: () => backend.connect(), claim, started });
  document.body.classList.add(configClass, varsClass);

  // Only now: the app may read what the page set up as its modules load.
  const [{ default: App }, { AppErrorBoundary }] = await Promise.all([
    import('../../src/app/pages/App'),
    import('../../src/app/components/error-boundary'),
  ]);
  createRoot(document.getElementById('root')!).render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
};
