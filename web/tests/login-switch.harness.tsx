// The password login form on a backend the suite (`login-switch.browser.mjs`)
// plays: the login switches to an account this device has signed in
// already, and switching to it fails.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { PasswordLoginForm } from '../src/app/pages/auth/login/PasswordLoginForm';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ServerInfoProvider } from '../src/app/hooks/useServerInfo';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type { AppBackend } from '../src/app/state/backend';
import type { ServerInfo } from '../src/backend/protocol.gen';

const api = {
  /** The commands the form sent, by name. */
  sent: [] as string[],
};

const backend = {
  accounts: { get: () => ({ phase: 'pending' }) },
  lastActive: undefined,
  client: {
    request: async (method: string) => {
      api.sent.push(method);
      if (method === 'auth.loginPassword') {
        return { account: '@someone:example.org', switched: true, sessionLeft: false };
      }
      if (method === 'accounts.setActive') throw new Error('no such account');
      throw new Error(`${method} is not played here`);
    },
  },
} as unknown as AppBackend;

const info = {
  baseUrl: 'https://matrix.example.org',
  slidingSync: true,
} as unknown as ServerInfo;

document.documentElement.classList.add(configClass, varsClass);

declare global {
  interface Window {
    loginHarness: typeof api;
  }
}
window.loginHarness = api;
createRoot(document.getElementById('root') as HTMLElement).render(
  <ClientConfigProvider value={{}}>
    <AuthServerProvider value="example.org">
      <ServerInfoProvider value={{ server: 'example.org', info, account: 'pending:slot' }}>
        <AppBackendProvider value={backend}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <MemoryRouter>
              <PasswordLoginForm />
            </MemoryRouter>
          </ScreenSizeProvider>
        </AppBackendProvider>
      </ServerInfoProvider>
    </AuthServerProvider>
  </ClientConfigProvider>
);
