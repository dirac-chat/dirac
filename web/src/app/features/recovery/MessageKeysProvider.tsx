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
import { MessageKeysStatus, backupKeyMissing, messageKeysStatus } from './messageKeys';

import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupChoice } from './backupChoice';

// The key of the backup comes from another device while this one syncs: the
// user is asked for the Recovery Key once it has not come for so long.
const STALL_TICK_MS = 5_000;
const STALL_TICKS = 24;
// How many ticks each sign-in has waited, kept across account switches.
const waitedTicks = new Map<string, number>();

/** Whether `missing` has lasted for two minutes of syncing. */
function useStalled(id: string, known: boolean, missing: boolean, syncing: boolean) {
  const [stalledFor, setStalledFor] = useState<string | undefined>(() =>
    (waitedTicks.get(id) ?? 0) >= STALL_TICKS ? id : undefined
  );
  useEffect(() => {
    if (known && !missing) {
      waitedTicks.delete(id);
      setStalledFor(undefined);
      return undefined;
    }
    const waited = waitedTicks.get(id) ?? 0;
    if (waited >= STALL_TICKS) {
      setStalledFor(id);
      return undefined;
    }
    if (!missing || !syncing) return undefined;
    const timer = window.setInterval(() => {
      const ticks = (waitedTicks.get(id) ?? 0) + 1;
      waitedTicks.set(id, ticks);
      if (ticks >= STALL_TICKS) {
        setStalledFor(id);
        window.clearInterval(timer);
      }
    }, STALL_TICK_MS);
    return () => window.clearInterval(timer);
  }, [id, known, missing, syncing]);
  return stalledFor === id;
}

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
  const stalled = useStalled(
    `${account} ${signIn}`,
    typeof backup?.backupAvailable === 'boolean' && session?.verified === true,
    backupKeyMissing(session, backup, off),
    session?.sync === 'running' && !session.refused
  );
  const shown = messageKeysStatus(session, backup, stalled, off);
  const progress = shown === 'loading' ? backup?.restore : undefined;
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
