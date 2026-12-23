// Devices & Encryption on the mock backend, with the verification dialog beside
// it as in the app, for what the page asks of the backend: each command is
// answered at once, with what the suite (`device-settings.browser.mjs`) set
// for it. The homeserver behind it asks for the account's password before it
// deletes a device or takes a new identity. `?app` plays the app's native
// side (`device-settings.tauri.ts`).

import { native } from './device-settings.tauri';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '@fontsource/inter/variable.css';
import '../src/index.css';
import '../src/colors.css';
import { AccountVerification } from '../src/app/features/verification/DeviceVerification';
import { MessageKeysProvider } from '../src/app/features/recovery/MessageKeysProvider';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../src/app/features/recovery/backupChoice';
import { DevicesPage } from '../src/app/features/preferences/pages/DevicesPage';
import { ScreenSize, ScreenSizeProvider } from '../src/app/hooks/useScreenSize';
import type {
  AccountSummary,
  BackendError as BackendErrorData,
  BackupInfo,
  Device,
  DeviceListStatus,
  KeyBackup,
  Session,
  UiaAnswer,
  Verification,
} from '../src/backend/protocol.gen';
import type { CommandName } from '../src/backend/client';
import {
  MockBackend,
  MockBackendProvider,
  backendError,
  exposeMockBackend,
} from './support/mockBackend';

document.body.classList.add(configClass, varsClass);

const PASSWORD = 'the account password';
const backend = new MockBackend({ account: '@me:example.org' });
const ACCOUNT: AccountSummary = {
  account: '@me:example.org',
  slot: 'slot-0',
  phase: 'ready',
  order: 0,
  sync: 'running',
  unread: { notifications: 0, mentions: 0 },
};

const session = backend.value(
  'session',
  {},
  {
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
  }
);
const verification = backend.value('verification', {}, null);
backend.value('accountData', { type: KEY_BACKUP_EVENT }, { enabled: true });
backend.value('accountData', { type: BACKUP_DISABLED_EVENT }, null);

const device = (deviceId: string, lastSeenTs: number): Device => ({
  deviceId,
  displayName: `Device ${deviceId}`,
  lastSeenTs,
  current: deviceId === 'MOCKDEVICE',
  hasKeys: true,
  verified: true,
  verificationError: false,
});
const devices = backend.value(
  'devices',
  {},
  {
    status: 'ready',
    devices: [
      device('MOCKDEVICE', 1_700_000_000_000),
      device('PHONE', 1_700_000_300_000),
      device('TABLET', 1_700_000_200_000),
      device('LAPTOP', 1_700_000_100_000),
    ],
  }
);
const keyBackup = backend.value(
  'keyBackup',
  {},
  {
    state: 'enabled',
    waiting: 0,
    uploadFailed: false,
    restoreFailed: false,
    restored: true,
    recovering: false,
  }
);
let backupInfo: BackupInfo = {
  version: '7',
  count: 3,
  keyMatches: true,
  trusted: true,
  setupUnfinished: false,
};

/** Commands the suite makes fail, until it takes the failure back. */
const failures = new Map<CommandName, Pick<BackendErrorData, 'code' | 'message'>>();
const refuse = (method: CommandName) => {
  const failure = failures.get(method);
  if (failure) throw backendError(failure.code, failure.message);
};

/** Asks for the account's password until it is right, as a homeserver does. */
const askPassword = async (requestId: number) => {
  let refused = false;
  for (;;) {
    const before = backend.replies.length;
    backend.deliver({
      t: 'ask',
      id: requestId,
      req: requestId,
      kind: 'uia',
      data: {
        flows: [['m.login.password']],
        completed: [],
        params: {},
        fallback: {},
        ...(refused ? { error: { errcode: 'M_FORBIDDEN', message: 'Invalid password' } } : {}),
      },
    });
    while (backend.replies.length === before) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    const reply = backend.replies[before] as UiaAnswer | null;
    if (reply === null) throw backendError('cancelled', 'The user gave up.');
    if (reply.stage === 'm.login.password' && reply.password === PASSWORD) return;
    refused = true;
  }
};

backend.handle('devices.linkSupport', () => null);
backend.handle('devices.accountManagement', () => ({ remove: {}, unreachable: false }));
backend.handle('devices.refresh', () => {
  devices.set({ ...devices.get(), status: 'ready' });
  return null;
});
backend.handle('devices.rename', ({ deviceId, displayName }) => {
  refuse('devices.rename');
  const list = devices.get();
  devices.set({
    ...list,
    devices: list.devices.map((row) => (row.deviceId === deviceId ? { ...row, displayName } : row)),
  });
  return null;
});
backend.handle('devices.delete', async ({ deviceIds }, _account, requestId) => {
  await askPassword(requestId);
  const list = devices.get();
  devices.set({
    ...list,
    devices: list.devices.filter((row) => !deviceIds.includes(row.deviceId)),
  });
  return null;
});
backend.handle('crypto.backupInfo', () => backupInfo);
backend.handle('crypto.restoreBackup', () => {
  refuse('crypto.restoreBackup');
  return { total: 3, imported: 1, skipped: 1, failed: 1 };
});
backend.handle('crypto.setUpBackup', () => {
  refuse('crypto.setUpBackup');
  return null;
});
backend.handle('crypto.recover', () => {
  refuse('crypto.recover');
  return null;
});
backend.handle('crypto.enableRecovery', () => ({ recoveryKey: 'made UP keyy' }));
backend.handle('crypto.changeRecoveryKey', () => ({
  recoveryKey: 'made UP next',
  change: 'change-1',
}));
backend.handle('crypto.keepRecoveryKey', () => {
  refuse('crypto.keepRecoveryKey');
  return null;
});
backend.handle('crypto.dropRecoveryKey', () => null);
backend.handle('crypto.resetIdentity', async (_params, _account, requestId) => {
  await askPassword(requestId);
  return { recoveryKey: 'made UP anew', change: 'reset-1' };
});
backend.handle('crypto.exportKeys', ({ into }) => {
  refuse('crypto.exportKeys');
  return into ? {} : { data: 'the exported keys' };
});
/** What each import was given: the text of the file it named. */
const imported: { id: string; text: string | undefined }[] = [];
backend.handle('crypto.importKeys', async ({ file }) => {
  imported.push({ id: file.id, text: await backend.staged.get(file.id)?.text() });
  refuse('crypto.importKeys');
  return { imported: 2, total: 5 };
});
backend.handle('crypto.requestDeviceVerification', () => null);
backend.handle('verification.request', () => null);
backend.handle('verification.accept', () => null);
backend.handle('verification.startSas', () => null);
backend.handle('verification.confirm', () => null);
backend.handle('verification.cancel', () => null);

const api = {
  session(fields: Partial<Session>) {
    session.set({ ...session.get(), ...fields });
  },
  keyBackup(fields: Partial<KeyBackup>) {
    keyBackup.set({ ...keyBackup.get(), ...fields });
  },
  /** The homeserver's backup, as the next read of it answers. */
  backupInfo(fields: Partial<BackupInfo>) {
    backupInfo = { ...backupInfo, ...fields };
  },
  device(deviceId: string, fields: Partial<Device>) {
    const list = devices.get();
    devices.set({
      ...list,
      devices: list.devices.map((row) => (row.deviceId === deviceId ? { ...row, ...fields } : row)),
    });
  },
  devicesStatus(status: DeviceListStatus) {
    devices.set({ ...devices.get(), status });
  },
  verification(next: Verification | null) {
    verification.set(next);
  },
  /** Makes a command fail from now on; without an error, answer again. */
  fail(method: CommandName, code?: BackendErrorData['code'], message = 'Refused here.') {
    if (code) failures.set(method, { code, message });
    else failures.delete(method);
  },
  imported: () => imported.slice(),
  nativeCalls: () => native.calls.slice(),
  /** What the app's Save dialog comes to from now on. */
  nativeSaves(outcome: 'saved' | 'dismissed') {
    native.saves = outcome;
  },
};

declare global {
  interface Window {
    deviceSettings: typeof api;
  }
}
window.deviceSettings = api;
exposeMockBackend(backend);

createRoot(document.getElementById('root') as HTMLElement).render(
  <MockBackendProvider backend={backend}>
    <ScreenSizeProvider value={ScreenSize.Desktop}>
      <MessageKeysProvider>
        <MemoryRouter>
          <DevicesPage who={ACCOUNT} accounts={[ACCOUNT]} />
        </MemoryRouter>
        <AccountVerification named={false} />
      </MessageKeysProvider>
    </ScreenSizeProvider>
  </MockBackendProvider>
);
