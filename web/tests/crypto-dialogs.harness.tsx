// The verification dialog and the recovery dialogs on a backend the suite
// (`crypto-dialogs.browser.mjs`) plays, for the orderings a live homeserver
// cannot be made to show on demand: an answer held while another window
// changes what is shown, a step whose delivery fails, a reset checked while
// another window started one, a key kept in another window, and a backup
// read again after a failed delete. `?view=` picks what is mounted:
// `verification` (the default), `reset`, `finish` or `delete`.

import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Text, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { DeviceVerification } from '../src/app/features/verification/DeviceVerification';
import {
  DeleteMessageBackup,
  FinishReset,
  ResetProgressNotice,
} from '../src/app/features/recovery/RecoveryDialogs';
import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT } from '../src/app/features/recovery/backupChoice';
import { useAccount, useStreamValue } from '../src/backend/hooks';
import type {
  BackendError as BackendErrorData,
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
const view = new URLSearchParams(window.location.search).get('view') ?? 'verification';

const backend = new MockBackend({ account: '@me:example.org' });
const baseSession: Session = {
  userId: '@me:example.org',
  deviceId: 'MOCKDEVICE',
  homeserver: 'https://matrix.example.org',
  sync: 'running',
  roomListLoaded: true,
  recovery: 'enabled',
  verified: true,
  identityReplaced: false,
  identityMissing: false,
};
const session = backend.value('session', {}, baseSession);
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
backend.handle('verification.accept', () => hold('verification.accept'));
backend.handle('verification.cancel', () => hold('verification.cancel'));
backend.handle('verification.scan', () => hold('verification.scan'));
backend.handle('verification.request', () => hold('verification.request'));
backend.handle('verification.requestUser', () => hold('verification.requestUser'));
backend.handle('crypto.requestDeviceVerification', () => hold('crypto.requestDeviceVerification'));
backend.handle('crypto.cancelReset', () => hold('crypto.cancelReset'));
backend.handle('crypto.stagedRecoveryKey', () => hold('crypto.stagedRecoveryKey'));
backend.handle('crypto.dropRecoveryKey', () => hold('crypto.dropRecoveryKey'));
backend.handle('crypto.keepRecoveryKey', () => hold('crypto.keepRecoveryKey'));
backend.handle('crypto.backupDeletionPlan', () => hold('crypto.backupDeletionPlan'));
backend.handle('crypto.deleteBackup', () => hold('crypto.deleteBackup'));

const api = {
  /** Shows a verification, as the backend's stream would. */
  show(next: Verification | null) {
    verification.set(next);
  },
  /** Changes the session, as the backend's stream would. */
  session(fields: Partial<Session>) {
    session.set({ ...session.get(), ...fields });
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

function Page() {
  const [generation, setGeneration] = useState(0);
  nextSession = () => setGeneration((current) => current + 1);
  if (view === 'reset') return <ResetNotice />;
  if (view === 'finish') return <Closable>{(close) => <FinishReset onClose={close} />}</Closable>;
  if (view === 'delete') {
    return <Closable>{(close) => <DeleteMessageBackup onClose={close} />}</Closable>;
  }
  return <DeviceVerification key={generation} />;
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <MockBackendProvider backend={backend}>
    <Page />
  </MockBackendProvider>
);
