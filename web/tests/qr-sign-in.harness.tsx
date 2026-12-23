// Signing in with a QR code, as each of its two devices sees it, on a
// backend the suite (`qr-sign-in-steps.browser.mjs`) plays step by step:
// `?view=login` is the login page of a homeserver that offers it, the
// default the Devices page's entry. `no-show` is a homeserver that lets only
// the other device show a code, `none` one that offers nothing.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { LinkDevice } from '../src/app/features/preferences/devices/LinkDevice';
import { Login } from '../src/app/pages/auth/login';
import { AuthServerProvider } from '../src/app/hooks/useAuthServer';
import { ClientConfigProvider } from '../src/app/hooks/useClientConfig';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ServerInfoProvider } from '../src/app/hooks/useServerInfo';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import type { QrLogin, ServerInfo } from '../src/backend/protocol.gen';
import {
  Deferred,
  MockBackend,
  MockBackendProvider,
  backendError,
  deferred,
  exposeMockBackend,
} from './support/mockBackend';

document.body.classList.add(configClass, varsClass);
const params = new URLSearchParams(window.location.search);
const phone = params.has('phone');
const login = params.get('view') === 'login';
const support = params.has('none') ? null : { show: !params.has('no-show') };
const theme = params.get('theme');
if (theme)
  document.body.classList.add(
    getTheme(undefined, theme === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
  );

const account = login ? 'pending:slot' : '@me:example.org';
const backend = new MockBackend({ account, pending: login });
const state = backend.value(login ? 'auth.qr' : 'devices.link', {}, null);
if (!login)
  backend.value(
    'session',
    {},
    {
      userId: account,
      deviceId: 'DESK',
      homeserver: 'https://matrix.example.org',
      sync: 'running',
      refused: false,
      roomListLoaded: true,
      recovery: 'enabled',
      verified: true,
      verificationError: false,
      verificationChecking: false,
      identityReplaced: false,
      identityDamaged: false,
      identityMissing: false,
    }
  );

/** The attempts the page started, oldest first, and the answer each waits for. */
const attempts: { attempt: string; scanned?: number[]; answer: Deferred<never> }[] = [];
const start = (attempt: string, scanned?: number[]) => {
  const answer = deferred<never>();
  attempts.push({ attempt, scanned, answer });
  state.set({ attempt, phase: 'starting' });
  return answer.promise;
};
const canceled: string[] = [];
const codes: { attempt: string; code: string }[] = [];
backend.handle('devices.linkSupport', () => support);
backend.handle('devices.link', ({ attempt, scanned }) => start(attempt, scanned));
backend.handle('auth.loginQr', ({ attempt, scanned }) => start(attempt, scanned));
backend.handle('devices.linkCancel', ({ attempt }) => {
  canceled.push(attempt);
  return null;
});
backend.handle('auth.qrCancel', ({ attempt }) => {
  canceled.push(attempt);
  return null;
});
backend.handle('devices.linkCheckCode', (given) => {
  codes.push(given);
  return null;
});
backend.handle('auth.qrCheckCode', (given) => {
  codes.push(given);
  return null;
});

/** Modules that look like a code of the size a sign-in has; nothing reads them. */
const modules = (seed: number): NonNullable<QrLogin['code']> => {
  const width = 45;
  let value = seed;
  const finder = (x: number, y: number) => {
    const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
    return ring <= 1 || ring === 3;
  };
  const cell = (x: number, y: number) => {
    const corner = (cx: number, cy: number) => x >= cx && x < cx + 7 && y >= cy && y < cy + 7;
    if (corner(0, 0)) return finder(x, y);
    if (corner(width - 7, 0)) return finder(x - width + 7, y);
    if (corner(0, width - 7)) return finder(x, y - width + 7);
    value = (value * 1103515245 + 12345) % 2147483648;
    return value % 7 < 3;
  };
  let text = '';
  for (let y = 0; y < width; y += 1)
    for (let x = 0; x < width; x += 1) text += cell(x, y) ? '1' : '0';
  return { width, modules: text };
};

const api = {
  attempts: () => attempts.map(({ attempt, scanned }) => ({ attempt, scanned })),
  canceled: () => canceled,
  codes: () => codes,
  /** What the backend says of the attempt started last. */
  tell(fields: Omit<Partial<QrLogin>, 'code'>, code?: number) {
    const { attempt } = attempts[attempts.length - 1];
    state.set({
      attempt,
      phase: 'starting',
      ...fields,
      ...(code === undefined ? {} : { code: modules(code) }),
    });
  },
  /** What it says of an attempt before. */
  tellOld(fields: Partial<QrLogin>) {
    state.set({ attempt: 'before', phase: 'starting', ...fields });
  },
  /** The attempt started last fails. */
  fail(failure: QrLogin['failure'], message: string) {
    const { attempt, answer } = attempts[attempts.length - 1];
    state.set({ attempt, phase: 'failed', failure, message });
    answer.reject(backendError('cancelled', message));
  },
  /** The attempt started last is through, for the device that is signed in. */
  done() {
    const { attempt, answer } = attempts[attempts.length - 1];
    state.set({ attempt, phase: 'done' });
    answer.resolve(null as never);
  },
};

declare global {
  interface Window {
    qrSignIn: typeof api;
  }
}
window.qrSignIn = api;
exposeMockBackend(backend);

const info: ServerInfo = {
  baseUrl: 'https://matrix.example.org',
  versions: ['v1.11'],
  slidingSync: true,
  passwordLogin: true,
  oauth: true,
  ...(support ? { qrLogin: support } : {}),
};

createRoot(document.getElementById('root') as HTMLElement).render(
  <MockBackendProvider backend={backend}>
    <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Desktop}>
      <ClientConfigProvider value={{}}>
        <MemoryRouter>
          <div style={{ maxWidth: 480, margin: '0 auto', padding: 16 }}>
            {login ? (
              <AuthServerProvider value="example.org">
                <ServerInfoProvider value={{ server: 'example.org', info, account }}>
                  <Login />
                </ServerInfoProvider>
              </AuthServerProvider>
            ) : (
              <LinkDevice />
            )}
          </div>
        </MemoryRouter>
      </ClientConfigProvider>
    </ScreenSizeProvider>
  </MockBackendProvider>
);
