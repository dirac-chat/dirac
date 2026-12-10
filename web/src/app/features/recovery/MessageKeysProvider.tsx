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
  useShownSessionVerification,
} from '../../../backend/hooks';
import { MessageKeysStatus, messageKeysStatus } from './messageKeys';

import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupChoice } from './backupChoice';

const STALL_MS = 30_000;
// The provider remounts on account switches. Keep the last acknowledgment
// for each account while its failure remains on the backend's stream.
const acknowledgedFailures = new Map<string, string>();

const MessageKeysContext = createContext<{
  status?: MessageKeysStatus;
  /**
   * `status` rests on this device's verification as last read, which is
   * being checked again: shown, but nothing acts on it until this clears.
   */
  rechecking?: boolean;
  progress?: RestoreProgress;
  error?: string;
  partial?: PartialBackupRestore;
  acknowledged?: boolean;
  acknowledge?: () => void;
}>({});

export function MessageKeysProvider({ children }: { children: ReactNode }) {
  const account = useAccount();
  const signIn = useSignIn();
  // What is shown keeps the last state through a recheck of this device's
  // verification, with `rechecking` beside it; an answer that is worse
  // replaces it at once.
  const session = useShownSessionVerification(account);
  const rechecking = session?.rechecking ?? false;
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
      rechecking: shown !== undefined && rechecking,
      progress,
      error,
      partial,
      acknowledged: dismissed,
      acknowledge,
    }),
    [shown, rechecking, progress, error, partial, dismissed, acknowledge]
  );
  return <MessageKeysContext.Provider value={value}>{children}</MessageKeysContext.Provider>;
}

export function useMessageKeys() {
  return useContext(MessageKeysContext);
}
