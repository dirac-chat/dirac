// The login page on a backend the suite (`login-switch.browser.mjs`) plays.
// By default the password form: the login switches to an account this
// device has signed in already, and switching to it fails. With
// `?view=lookup` the lookup of the homeserver, which the homeserver limits
// the first time. With `?view=slow` a password login whose answer and
// account activation the suite releases by hand. With `?view=picker` the
// whole sign-in page with its homeserver field, on two homeservers, the
// lookup of the second held until the suite releases it.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { PasswordLoginForm } from '../src/app/pages/auth/login/PasswordLoginForm';
import { AppBackendProvider } from '../src/app/components/BackendLoader';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ServerInfoProvider, useServerInfo } from '../src/app/hooks/useServerInfo';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type { AppBackend } from '../src/app/state/backend';
import type { AccountSummary, ServerInfo } from '../src/backend/protocol.gen';
import { BackendError } from '../src/backend/client';
import { ServerInfoLoader } from '../src/app/pages/auth/ServerInfoLoader';
import { AuthLayout } from '../src/app/pages/auth/AuthLayout';
import { LOGIN_PATH } from '../src/app/pages/paths';

type Deferred = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

let pendingLogin: Deferred | undefined;
const accountListeners = new Set<() => void>();
const accounts = new Map<string, AccountSummary>();

let heldLookup: (() => void) | undefined;

const api = {
  /** The commands the form sent, by name. */
  sent: [] as string[],
  /** The servers looked up and the servers password logins went to, in order. */
  calls: [] as { method: string; server?: string }[],
  /** Answers the held lookup of the second homeserver. */
  releaseLookup: () => {
    const release = heldLookup;
    heldLookup = undefined;
    release?.();
  },
  /** Fails the in-flight slow password login with an invalid-password error. */
  rejectLogin: () => {
    const current = pendingLogin;
    pendingLogin = undefined;
    current?.reject(
      new BackendError({
        code: 'matrix',
        message: 'Invalid password',
        matrix: { errcode: 'M_FORBIDDEN', status: 403 },
      })
    );
  },
  /** Completes the in-flight slow password login before the account becomes ready. */
  resolveLogin: () => {
    const current = pendingLogin;
    pendingLogin = undefined;
    current?.resolve({
      account: '@someone:example.org',
      deviceId: 'DEVICE1',
      switched: false,
      sessionLeft: false,
    });
  },
  /** Marks the signed-in account ready in the replica so `waitForAccount` resolves. */
  markAccountReady: () => {
    accounts.delete('pending:slot');
    accounts.set('@someone:example.org', {
      account: '@someone:example.org',
      slot: 'slot',
      phase: 'ready',
    } as AccountSummary);
    accountListeners.forEach((listener) => listener());
  },
};

const info = {
  baseUrl: 'https://matrix.example.org',
  slidingSync: true,
} as unknown as ServerInfo;

const view = new URLSearchParams(window.location.search).get('view');
const lookup = view === 'lookup';
const slow = view === 'slow';
const picker = view === 'picker';
const servers = ['one.example', 'two.example', 'three.example', 'sso.example'];
if (!lookup) {
  accounts.set('pending:slot', { account: 'pending:slot', phase: 'pending' } as AccountSummary);
}

/** The password form where the server offers password login, as on the login page. */
function PasswordOrNot() {
  const { info: found } = useServerInfo();
  return found.passwordLogin ? <PasswordLoginForm /> : <p>Single sign-on only.</p>;
}

function RefreshLookup() {
  const [revision, setLookup] = React.useState(0);
  return (
    <>
      <button type="button" onClick={() => setLookup(revision + 1)}>
        Look up again
      </button>
      <ServerInfoLoader lookup={revision}>
        <PasswordLoginForm />
      </ServerInfoLoader>
    </>
  );
}

const backend = {
  accounts: {
    get: (account: string) => accounts.get(account),
    all: () => Array.from(accounts.values()),
    subscribe: (listener: () => void) => {
      accountListeners.add(listener);
      return () => {
        accountListeners.delete(listener);
      };
    },
  },
  onLost: () => () => undefined,
  lastActive: undefined,
  client: {
    request: async (method: string, params?: { server?: string }) => {
      api.sent.push(method);
      api.calls.push({ method, server: params?.server });
      if (picker && method === 'auth.discover') {
        const server = params?.server ?? '';
        if (!servers.includes(server)) throw new BackendError({ code: 'not_found', message: '' });
        if (server === 'two.example') {
          await new Promise<void>((resolve) => {
            heldLookup = resolve;
          });
        }
        return {
          ...info,
          baseUrl: `https://matrix.${server}`,
          passwordLogin: server !== 'sso.example',
        };
      }
      if (picker && method === 'auth.loginPassword') {
        // Never answered: the suite only checks where it went.
        return new Promise(() => {});
      }
      if (method === 'accounts.beginLogin') {
        accounts.set('pending:slot', {
          account: 'pending:slot',
          phase: 'pending',
        } as AccountSummary);
        return { account: 'pending:slot' };
      }
      if (method === 'auth.discover') {
        if (view === 'refresh') {
          const asked = api.sent.filter((sent) => sent === 'auth.discover').length;
          if (asked === 2) throw new Error('Lookup failed');
          return info;
        }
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
        if (slow) {
          return new Promise((resolve, reject) => {
            pendingLogin = { resolve, reject };
          });
        }
        return { account: '@someone:example.org', switched: true, sessionLeft: false };
      }
      if (method === 'accounts.setActive') {
        if (slow) return undefined;
        throw new Error('no such account');
      }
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
  <ClientConfigProvider
    value={picker ? { allowCustomHomeservers: true, homeserverList: servers.slice(0, 2) } : {}}
  >
    <AuthServerProvider value="example.org">
      <AppBackendProvider value={backend}>
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <MemoryRouter
            initialEntries={[
              (view === 'refresh' && '/refresh') || (picker && '/login/one.example/') || '/',
            ]}
          >
            {picker && (
              <Routes>
                <Route element={<AuthLayout />}>
                  <Route
                    path={LOGIN_PATH}
                    element={
                      <ServerInfoLoader>
                        <PasswordOrNot />
                      </ServerInfoLoader>
                    }
                  />
                </Route>
              </Routes>
            )}
            {!picker && lookup && (
              <ServerInfoLoader>
                <p>The homeserver was found.</p>
              </ServerInfoLoader>
            )}
            {!picker && !lookup && (
              <Routes>
                <Route path="/refresh" element={<RefreshLookup />} />
                <Route path="/home/*" element={<p>Opened home.</p>} />
                <Route
                  path="*"
                  element={
                    <ServerInfoProvider
                      value={{ server: 'example.org', info, account: 'pending:slot' }}
                    >
                      <PasswordLoginForm />
                    </ServerInfoProvider>
                  }
                />
              </Routes>
            )}
          </MemoryRouter>
        </ScreenSizeProvider>
      </AppBackendProvider>
    </AuthServerProvider>
  </ClientConfigProvider>
);
