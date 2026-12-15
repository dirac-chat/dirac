// What the user is told about a sign-out and a failed sign-in, on a backend
// the suite (`sign-out.browser.mjs`) plays. `?view=running`: a sign-out
// under way; `?view=stopped`: one that stopped part way; `?view=login`: a
// sign-in the homeserver accepted that could not start on this device;
// `?view=loading`: an account still loading, whose sign-out fails before it
// starts; `?view=ended`: a session the homeserver ended, whose sign-out
// fails once; `?view=expired`: a session that expired; `?view=notKnown`: a
// sign-out that stopped part way while nobody knows whether the account's
// deletion went through. `&theme=light` and `&screen=phone` pick the look
// for captures; the default is dark on a desktop.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { MockBackend, exposeMockBackend } from './support/mockBackend';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { BackendProvider } from '../src/backend/hooks';
import { ClientRoot } from '../src/app/pages/client/ClientRoot';
import { PasswordLoginForm } from '../src/app/pages/auth/login/PasswordLoginForm';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ServerInfoProvider } from '../src/app/hooks/useServerInfo';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import type { AccountSummary, ServerInfo } from '../src/backend/protocol.gen';
import { BackendError } from '../src/backend/client';

const params = new URLSearchParams(window.location.search);
const view = params.get('view') ?? 'running';
const backend = new MockBackend({ account: '@someone:example.org' });
const summary: AccountSummary = {
  account: '@someone:example.org',
  slot: 'slot-1',
  signIn: 'sign-in-1',
  phase: 'ready',
  userId: '@someone:example.org',
  deviceId: 'MOCKDEVICE',
  homeserver: 'https://matrix.example.org',
  order: 0,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
  cleaning:
    view === 'running' || view === 'stopped' || view === 'notKnown'
      ? { removing: true, running: view === 'running', deleted: false }
      : undefined,
  deletion: view === 'notKnown' ? 'notKnown' : undefined,
  attention: ({ ended: 'loggedOut', expired: 'softLogout' } as const)[view as 'ended'],
};
backend.fixture('accounts', {}, null)?.upsert(summary, {
  ...summary,
  account: 'pending:slot',
  slot: 'slot',
  signIn: undefined,
  phase: 'pending',
  userId: undefined,
  cleaning: undefined,
  order: 1,
});
let removals = 0;
backend.handle('accounts.remove', () => {
  removals += 1;
  if (view === 'loading' || (view === 'ended' && removals === 1)) {
    throw new BackendError({ code: 'internal', message: 'the account registry did not answer' });
  }
  return { sessionEnded: true, neverReached: false };
});
backend.handle('auth.loginPassword', () => {
  throw new BackendError({
    code: 'internal',
    message:
      'opening the account’s stores: the disk is full. Dirac could not yet delete what this sign-in stored on this device; finish signing out to delete it.',
  });
});
exposeMockBackend(backend);

const info = { baseUrl: 'https://matrix.example.org', slidingSync: true } as unknown as ServerInfo;
// ClientRoot's notification listeners read the data router's route matches.
const router = createMemoryRouter([
  {
    path: '*',
    element:
      view === 'login' ? (
        <ServerInfoProvider value={{ server: 'example.org', info, account: 'pending:slot' }}>
          <PasswordLoginForm />
        </ServerInfoProvider>
      ) : (
        <ClientRoot>
          <p>The old chat.</p>
        </ClientRoot>
      ),
  },
]);

document.documentElement.classList.add(
  configClass,
  varsClass,
  getTheme(undefined, params.get('theme') === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
);
createRoot(document.getElementById('root') as HTMLElement).render(
  <ClientConfigProvider value={{}}>
    <AuthServerProvider value="example.org">
      <AppBackendProvider value={backend.app}>
        <BackendProvider replica={backend.replica}>
          <ScreenSizeProvider
            value={params.get('screen') === 'phone' ? ScreenSize.Mobile : ScreenSize.Desktop}
          >
            <RouterProvider router={router} />
          </ScreenSizeProvider>
        </BackendProvider>
      </AppBackendProvider>
    </AuthServerProvider>
  </ClientConfigProvider>
);
