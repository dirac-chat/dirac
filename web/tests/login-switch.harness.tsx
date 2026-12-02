// The login page on a backend the suite (`login-switch.browser.mjs`) plays.
// By default the password form: the login switches to an account this
// device has signed in already, and switching to it fails. With
// `?view=lookup` the lookup of the homeserver, which the homeserver limits
// the first time.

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
import { BackendError } from '../src/backend/client';
import { ServerInfoLoader } from '../src/app/pages/auth/ServerInfoLoader';

const api = {
  /** The commands the form sent, by name. */
  sent: [] as string[],
};

const info = {
  baseUrl: 'https://matrix.example.org',
  slidingSync: true,
} as unknown as ServerInfo;

const lookup = new URLSearchParams(window.location.search).get('view') === 'lookup';

const backend = {
  accounts: { get: () => ({ phase: 'pending' }), all: () => [] },
  lastActive: undefined,
  client: {
    request: async (method: string) => {
      api.sent.push(method);
      if (method === 'accounts.beginLogin') return { account: 'pending:slot' };
      if (method === 'auth.discover') {
        // Limited the first time, as Continuwuity limits it, with no time given.
        if (api.sent.filter((sent) => sent === 'auth.discover').length === 1) {
          throw new BackendError({
            code: 'matrix',
            message: 'Rate limit exceeded.',
            matrix: { errcode: 'M_LIMIT_EXCEEDED', status: 429 },
          });
        }
        return info;
      }
      if (method === 'auth.loginPassword') {
        return { account: '@someone:example.org', switched: true, sessionLeft: false };
      }
      if (method === 'accounts.setActive') throw new Error('no such account');
      throw new Error(`${method} is not played here`);
    },
  },
} as unknown as AppBackend;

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
      <AppBackendProvider value={backend}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <MemoryRouter>
            {lookup ? (
              <ServerInfoLoader>
                <p>The homeserver was found.</p>
              </ServerInfoLoader>
            ) : (
              <ServerInfoProvider value={{ server: 'example.org', info, account: 'pending:slot' }}>
                <PasswordLoginForm />
              </ServerInfoProvider>
            )}
          </MemoryRouter>
        </ScreenSizeProvider>
      </AppBackendProvider>
    </AuthServerProvider>
  </ClientConfigProvider>
);
