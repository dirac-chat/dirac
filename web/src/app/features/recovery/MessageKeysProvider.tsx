import React, { ReactNode, createContext, useContext, useEffect, useMemo, useState } from 'react';
import { RestoreProgress } from '../../../backend/protocol.gen';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { MessageKeysStatus, messageKeysStatus } from './messageKeys';

import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupTurnedOff } from './backupChoice';

const STALL_MS = 30_000;

const MessageKeysContext = createContext<{
  status?: MessageKeysStatus;
  progress?: RestoreProgress;
  error?: string;
}>({});

export function MessageKeysProvider({ children }: { children: ReactNode }) {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const backup = useStreamValue('keyBackup', {}, account);
  const backupChoice = useStreamValue('accountData', { type: KEY_BACKUP_EVENT }, account);
  const oldChoice = useStreamValue('accountData', { type: BACKUP_DISABLED_EVENT }, account);
  const off = backupTurnedOff(backupChoice, oldChoice);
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
  const progress = backup?.restore;
  const error = backup?.recoveryError;
  const value = useMemo(() => ({ status: shown, progress, error }), [shown, progress, error]);
  return <MessageKeysContext.Provider value={value}>{children}</MessageKeysContext.Provider>;
}

export function useMessageKeys() {
  return useContext(MessageKeysContext);
}
