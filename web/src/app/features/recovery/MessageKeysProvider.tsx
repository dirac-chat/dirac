import React, { ReactNode, createContext, useContext, useEffect, useMemo, useState } from 'react';
import { RestoreProgress } from '../../../backend/protocol.gen';
import { useAccount, useStreamValue } from '../../../backend/hooks';
import { MessageKeysStatus, messageKeysStatus } from './messageKeys';

const STALL_MS = 30_000;

const MessageKeysContext = createContext<{
  status?: MessageKeysStatus;
  progress?: RestoreProgress;
}>({});

export function MessageKeysProvider({ children }: { children: ReactNode }) {
  const account = useAccount();
  const session = useStreamValue('session', {}, account);
  const backup = useStreamValue('keyBackup', {}, account);
  const status = messageKeysStatus(session, backup);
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
  const shown = messageKeysStatus(session, backup, stalled);
  const progress = backup?.restore;
  const value = useMemo(() => ({ status: shown, progress }), [shown, progress]);
  return <MessageKeysContext.Provider value={value}>{children}</MessageKeysContext.Provider>;
}

export function useMessageKeys() {
  return useContext(MessageKeysContext);
}
