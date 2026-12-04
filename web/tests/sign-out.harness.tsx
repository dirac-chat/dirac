// What the user is told about a sign-out and a failed sign-in, on a backend
// the suite (`sign-out.browser.mjs`) plays. `?view=running`: a sign-out
// under way; `?view=stopped`: one that stopped part way; `?view=login`: a
// sign-in the homeserver accepted that could not start on this device.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { MockBackend, exposeMockBackend } from './support/mockBackend';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { BackendProvider } from '../src/backend/hooks';
import { ClientRoot } from '../src/app/pages/client/ClientRoot';
import { PasswordLoginForm } from '../src/app/pages/auth/login/PasswordLoginForm';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ServerInfoProvider } from '../src/app/hooks/useServerInfo';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type { AccountSummary, ServerInfo } from '../src/backend/protocol.gen';
import { BackendError } from '../src/backend/client';

const view = new URLSearchParams(window.location.search).get('view') ?? 'running';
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
  cleaning: { removing: true, running: view === 'running' },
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
backend.handle('accounts.remove', () => ({ sessionEnded: true, neverReached: false }));
backend.handle('auth.loginPassword', () => {
  throw new BackendError({
    code: 'internal',
    message:
      'opening the account’s stores: the disk is full. Dirac could not yet delete what this sign-in stored on this device; finish signing out to delete it.',
  });
});
exposeMockBackend(backend);

const info = { baseUrl: 'https://matrix.example.org', slidingSync: true } as unknown as ServerInfo;

document.documentElement.classList.add(configClass, varsClass);
createRoot(document.getElementById('root') as HTMLElement).render(
  <ClientConfigProvider value={{}}>
    <AuthServerProvider value="example.org">
      <AppBackendProvider value={backend.app}>
        <BackendProvider replica={backend.replica}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <MemoryRouter>
              {view === 'login' ? (
                <ServerInfoProvider
                  value={{ server: 'example.org', info, account: 'pending:slot' }}
                >
                  <PasswordLoginForm />
                </ServerInfoProvider>
              ) : (
                <ClientRoot>
                  <p>The old chat.</p>
                </ClientRoot>
              )}
            </MemoryRouter>
          </ScreenSizeProvider>
        </BackendProvider>
      </AppBackendProvider>
    </AuthServerProvider>
  </ClientConfigProvider>
);
