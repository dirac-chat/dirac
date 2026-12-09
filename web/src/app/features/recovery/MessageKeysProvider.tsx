import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { PartialBackupRestore, RestoreProgress } from '../../../backend/protocol.gen';
import {
  useAccount,
  useSignIn,
  useStreamValue,
  useSessionVerification,
} from '../../../backend/hooks';
import { MessageKeysStatus, messageKeysStatus } from './messageKeys';

import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupChoice } from './backupChoice';

const STALL_MS = 30_000;
// The provider remounts on account switches. Keep the last acknowledgment
// for each account while its failure remains on the backend's stream.
const acknowledgedFailures = new Map<string, string>();

const MessageKeysContext = createContext<{
  status?: MessageKeysStatus;
  progress?: RestoreProgress;
  error?: string;
  partial?: PartialBackupRestore;
  acknowledged?: boolean;
  acknowledge?: () => void;
}>({});

export function MessageKeysProvider({ children }: { children: ReactNode }) {
  const account = useAccount();
  const signIn = useSignIn();
  const session = useSessionVerification(account);
  const backup = useStreamValue('keyBackup', {}, account);
  const choice = useStreamValue('accountData', { type: KEY_BACKUP_EVENT }, account);
  const oldChoice = useStreamValue('accountData', { type: BACKUP_DISABLED_EVENT }, account);
  const off = backupChoice(choice, oldChoice) ?? true;
  const status = messageKeysStatus(session, backup, false, off);
  const waiting = status === 'waiting' || status === 'loading';
  const done = backup?.restore?.done;
  const total = backup?.restore?.total;
  const backupState = backup?.state;
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    if (!waiting) return undefined;
    const timer = window.setTimeout(() => setStalled(true), STALL_MS);
    return () => window.clearTimeout(timer);
  }, [account, waiting, status, done, total, backupState]);
  const shown = messageKeysStatus(session, backup, stalled, off);
  const progress = shown === 'loading' || shown === 'stalled' ? backup?.restore : undefined;
  const error = shown === 'failed' ? backup?.recoveryError ?? backup?.restoreError : undefined;
  const partial = off ? undefined : backup?.restorePartial;
  const failure =
    shown === 'failed'
      ? JSON.stringify([signIn, session?.deviceId, error, partial?.failed, partial?.total])
      : undefined;
  const [acknowledged, setAcknowledged] = useState(() => acknowledgedFailures.get(account));
  const acknowledge = useCallback(() => {
    if (!failure) return;
    acknowledgedFailures.set(account, failure);
    setAcknowledged(failure);
  }, [account, failure]);
  const dismissed = failure !== undefined && acknowledged === failure;
  const value = useMemo(
    () => ({
      status: shown,
      progress,
      error,
      partial,
      acknowledged: dismissed,
      acknowledge,
    }),
    [shown, progress, error, partial, dismissed, acknowledge]
  );
  return <MessageKeysContext.Provider value={value}>{children}</MessageKeysContext.Provider>;
}

export function useMessageKeys() {
  return useContext(MessageKeysContext);
}
