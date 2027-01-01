// The verification dialog and the recovery dialogs on a backend the suite
// (`crypto-dialogs.browser.mjs`) plays, for the orderings a live homeserver
// cannot be made to show on demand: an answer held while another window
// changes what is shown, a step whose delivery fails, a reset checked while
// another window started one, a key kept in another window, and a backup
// read again after a failed delete; and the Devices page with and without
// the pages of the account's identity provider. `?view=` picks what is
// mounted: `verification` (the default), `reset`, `finish`, `delete`,
// `message-keys`, `verify-with-recovery` or `devices`.

import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { Text, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { AccountVerification } from '../src/app/features/verification/DeviceVerification';
import {
  DeleteMessageBackup,
  FinishReset,
  MessageKeysDialog,
  SetUpRecovery,
  ResetProgressNotice,
  VerifyWithRecovery,
} from '../src/app/features/recovery/RecoveryDialogs';
import { MessageKeysProvider } from '../src/app/features/recovery/MessageKeysProvider';
import { SignInVerification } from '../src/app/features/recovery/SignInVerification';
import { markSignIn, signInToAsk } from '../src/app/features/recovery/signInVerificationState';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../src/app/features/recovery/backupChoice';
import { DevicesPage } from '../src/app/features/preferences/pages/DevicesPage';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import { ThemeKind, getTheme } from '../src/app/hooks/useTheme';
import { MediaAutoLoadPrompt } from '../src/app/features/media-auto-load/MediaAutoLoadPrompt';
import { UnverifiedTab } from '../src/app/pages/client/sidebar/UnverifiedTab';
import { useAccount, useStreamValue } from '../src/backend/hooks';
import type {
  AccountManagement,
  AccountSummary,
  BackendError as BackendErrorData,
  Device,
  DeviceListStatus,
  KeyBackup,
  Session,
  Verification,
} from '../src/backend/protocol.gen';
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
const view = params.get('view') ?? 'verification';
// `phone` shows the phone's pages in place of the dialogs, `theme` one of the
// app's, and the suite sets the system bars' insets as Android does.
const phone = params.has('phone');
const theme = params.get('theme');
if (theme)
  document.body.classList.add(
    getTheme(undefined, theme === 'light' ? ThemeKind.Light : ThemeKind.Dark).id
  );

const backend = new MockBackend({ account: '@me:example.org' });
const ACCOUNT: AccountSummary = {
  account: '@me:example.org',
  slot: 'slot-0',
  phase: 'ready',
  order: 0,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
};
const baseSession: Session = {
  userId: '@me:example.org',
  deviceId: 'MOCKDEVICE',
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
};
// The sign-in prompt and its first session snapshot must describe the same login.
if (view === 'sign-in') markSignIn(baseSession.userId, baseSession.deviceId);
const session = backend.value(
  'session',
  {},
  view === 'sign-in' ? { ...baseSession, verified: false, identityDamaged: true } : baseSession
);
const verification = backend.value('verification', {}, null);
// The account's backup setting, which the backup dialogs read: on.
backend.value('accountData', { type: KEY_BACKUP_EVENT }, { enabled: true });
backend.value('accountData', { type: BACKUP_DISABLED_EVENT }, null);

/**
 * The answers the suite gives, by command: each call waits for the suite to
 * release it, in order.
 */
const held = new Map<string, Deferred<unknown>[]>();
const hold = (method: string): Promise<never> => {
  const answer = deferred<unknown>();
  held.set(method, [...(held.get(method) ?? []), answer]);
  return answer.promise as Promise<never>;
};
backend.handle('devices.linkSupport', () => null);
backend.handle('verification.accept', () => hold('verification.accept'));
backend.handle('verification.cancel', () => hold('verification.cancel'));
backend.handle('verification.confirm', () => hold('verification.confirm'));
backend.handle('verification.scan', () => hold('verification.scan'));
backend.handle('verification.request', () => hold('verification.request'));
backend.handle('crypto.requestDeviceVerification', (params) => {
  api.deviceAsked = params;
  return hold('crypto.requestDeviceVerification');
});
backend.handle('verification.requestUser', () => hold('verification.requestUser'));
backend.handle('crypto.recover', () => hold('crypto.recover'));
backend.handle('crypto.cancelReset', () => hold('crypto.cancelReset'));
backend.handle('crypto.stagedRecoveryKey', () => hold('crypto.stagedRecoveryKey'));
backend.handle('crypto.dropRecoveryKey', () => hold('crypto.dropRecoveryKey'));
backend.handle('crypto.keepRecoveryKey', () => hold('crypto.keepRecoveryKey'));
backend.handle('crypto.backupDeletionPlan', () => hold('crypto.backupDeletionPlan'));
backend.handle('crypto.deleteBackup', () => hold('crypto.deleteBackup'));
backend.handle('crypto.restoreBackup', () => hold('crypto.restoreBackup'));
backend.handle('crypto.enableRecovery', () => hold('crypto.enableRecovery'));

// The Devices page: this device and two others, a backup in use, and the
// identity provider's pages the suite sets (none at first).
const device = (deviceId: string, current: boolean): Device => ({
  deviceId,
  displayName: current ? 'This laptop' : `Device ${deviceId}`,
  lastSeenTs: 1_700_000_000_000,
  current,
  hasKeys: true,
  verified: true,
  verificationError: false,
});
const devices = backend.value(
  'devices',
  {},
  {
    status: 'ready',
    devices: [device('MOCKDEVICE', true), device('PHONE', false), device('TABLET', false)],
  }
);
const backup = backend.value(
  'keyBackup',
  {},
  {
    state: 'enabled',
    waiting: 0,
    uploadFailed: false,
    restoreFailed: false,
    restored: false,
    recovering: false,
  }
);
backend.handle('crypto.backupInfo', () =>
  Promise.resolve({
    version: '1',
    count: 3,
    keyMatches: true,
    trusted: true,
    setupUnfinished: false,
  })
);
let management: AccountManagement = { remove: {}, unreachable: false };
// `held` keeps the first answer about the identity provider back.
let managementHeld = params.has('held');
backend.handle('devices.accountManagement', ({ deviceIds }) =>
  managementHeld
    ? hold('devices.accountManagement')
    : Promise.resolve({
        ...management,
        remove: Object.fromEntries(
          Object.entries(management.remove).filter(([id]) => deviceIds.includes(id))
        ),
      })
);
backend.handle('devices.refresh', () => {
  devices.set({ ...devices.get(), status: 'ready' });
  return null;
});
backend.handle('devices.delete', (_params, _account, requestId) => {
  backend.deliver({
    t: 'ask',
    id: requestId,
    req: requestId,
    kind: 'uia',
    data: { flows: [['m.login.password']], completed: [], params: {}, fallback: {} },
  });
  return hold('devices.delete');
});

const api = {
  backup(fields: Partial<KeyBackup>) {
    backup.set({ ...backup.get(), ...fields });
  },
  /** Shows a verification, as the backend's stream would. */
  show(next: Verification | null) {
    verification.set(next);
  },
  /** Changes the session, as the backend's stream would. */
  session(fields: Partial<Session>) {
    session.set({ ...session.get(), ...fields });
  },
  signInPending() {
    return signInToAsk(baseSession.userId, baseSession.deviceId);
  },
  device(deviceId: string, fields: Partial<Device>) {
    const snapshot = devices.get();
    const previous = snapshot.devices.find((row) => row.deviceId === deviceId);
    devices.set({
      ...snapshot,
      devices: previous
        ? snapshot.devices.map((row) => (row === previous ? { ...row, ...fields } : row))
        : [...snapshot.devices, { ...device(deviceId, false), ...fields }],
    });
  },
  removeDevice(deviceId: string) {
    const snapshot = devices.get();
    devices.set({
      ...snapshot,
      devices: snapshot.devices.filter((row) => row.deviceId !== deviceId),
    });
  },
  devicesStatus(status: DeviceListStatus) {
    devices.set({ ...devices.get(), status });
  },
  gap(stream: 'session' | 'devices') {
    (stream === 'session' ? session : devices).gap();
  },
  resume(stream: 'session' | 'devices') {
    (stream === 'session' ? session : devices).resume();
  },
  /** How many calls of a command wait for their answer. */
  waiting(method: string): number {
    return held.get(method)?.length ?? 0;
  },
  /**
   * Answers the oldest waiting call of a command: with `value`, or the
   * error `error` when given.
   */
  answer(method: string, value: unknown, error?: Pick<BackendErrorData, 'code' | 'message'>) {
    const [first, ...rest] = held.get(method) ?? [];
    if (!first) throw new Error(`no call of ${method} waits`);
    held.set(method, rest);
    if (error) first.reject(backendError(error.code, error.message));
    else first.resolve(value);
  },
  /**
   * The pages of the identity provider the backend gives from now on, as a
   * homeserver that starts or stops publishing them would.
   */
  management(next: AccountManagement) {
    management = next;
  },
  /** Whether the answers about the identity provider wait for the suite. */
  holdManagement(held: boolean) {
    managementHeld = held;
  },
  /** Mounts a prompt that opens by itself in the Android app. */
  prompt() {
    openPrompt();
  },
  /** What the page last asked of one other device. */
  deviceAsked: undefined as unknown,
  /** Whether the page asked for a new reset. */
  resetAsked: false,
  /**
   * Signs out and in again: the verification dialog of the session goes,
   * with the verification it showed, and the new session's comes.
   */
  replaceSession() {
    verification.set(null);
    nextSession();
  },
};

declare global {
  interface Window {
    cryptoDialogs: typeof api;
  }
}
window.cryptoDialogs = api;
exposeMockBackend(backend);

function ResetNotice() {
  const account = useAccount();
  const current = useStreamValue('session', {}, account);
  const [asked, setAsked] = useState(false);
  if (asked) return <Text>The reset dialog is open.</Text>;
  if (!current?.resetProgress) return <Text>No reset.</Text>;
  return (
    <ResetProgressNotice
      progress={current.resetProgress}
      resetId={current.resetId}
      onFinish={() => undefined}
      onReset={() => {
        api.resetAsked = true;
        setAsked(true);
      }}
    />
  );
}

function Closable({ children }: { children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(true);
  if (!open) return <Text>The dialog is closed.</Text>;
  return <>{children(() => setOpen(false))}</>;
}

let nextSession: () => void = () => undefined;
let openPrompt: () => void = () => undefined;

function Page() {
  const [generation, setGeneration] = useState(0);
  nextSession = () => setGeneration((current) => current + 1);
  const [prompting, setPrompting] = useState(false);
  openPrompt = () => setPrompting(true);
  if (view === 'reset') return <ResetNotice />;
  if (view === 'finish') return <Closable>{(close) => <FinishReset onClose={close} />}</Closable>;
  if (view === 'delete') {
    return <Closable>{(close) => <DeleteMessageBackup onClose={close} />}</Closable>;
  }
  if (view === 'message-keys') {
    return (
      <MessageKeysProvider>
        <Closable>{(close) => <MessageKeysDialog onClose={close} openDevices={close} />}</Closable>
      </MessageKeysProvider>
    );
  }
  if (view === 'set-up-recovery') {
    return <Closable>{(close) => <SetUpRecovery onClose={close} />}</Closable>;
  }
  if (view === 'verify-with-recovery') {
    return <Closable>{(close) => <VerifyWithRecovery onClose={close} />}</Closable>;
  }
  if (view === 'sign-in') return <SignInVerification />;
  if (view === 'rail' || view === 'message-keys-rail') {
    return (
      <MessageKeysProvider>
        <UnverifiedTab />
        <AccountVerification named={false} />
        {prompting && <MediaAutoLoadPrompt />}
      </MessageKeysProvider>
    );
  }
  if (view === 'devices') {
    return (
      <MessageKeysProvider>
        <DevicesPage key={generation} who={ACCOUNT} accounts={[ACCOUNT]} />
      </MessageKeysProvider>
    );
  }
  return <AccountVerification key={generation} named={false} />;
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <MockBackendProvider backend={backend}>
    <ScreenSizeProvider value={phone ? ScreenSize.Mobile : ScreenSize.Desktop}>
      <MemoryRouter>
        <Page />
      </MemoryRouter>
    </ScreenSizeProvider>
  </MockBackendProvider>
);
