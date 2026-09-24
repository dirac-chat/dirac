import { useAtom } from 'jotai';
import { useSetAtom } from 'jotai/react';
import { useCallback, useEffect, useRef } from 'react';
import { CryptoEvent, CryptoEventHandlerMap } from 'matrix-js-sdk/lib/crypto-api';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import {
  setBackupRestoreStateAtom,
  backupRestoreProgressAtom,
  BackupProgressStatus,
} from '../../state/backupRestore';
import { cryptoRecoveryStatusAtom, defaultCryptoRecoveryStatus } from '../../state/cryptoRecovery';
import { backupInfoTrusted, getCryptoRecoveryStatus, restoreKeyBackup } from './cryptoRecovery';
import { isBackupRestored } from './keyBackupRestoreRecord';
import { isKeyBackupDisabled } from './keyBackupPreference';

export function ClientCryptoRecovery() {
  const mx = useMatrixClient();
  const [cryptoStatus, setCryptoStatus] = useAtom(cryptoRecoveryStatusAtom);
  const setBackupRestoreState = useSetAtom(setBackupRestoreStateAtom);
  const setRestoreProgress = useSetAtom(backupRestoreProgressAtom);

  const reconcileInFlightRef = useRef(false);
  const reconcileQueuedRef = useRef(false);
  const restoreAttemptedForUsableCycleRef = useRef(false);

  const runRestore = useCallback(async () => {
    const crypto = mx.getCrypto();
    if (!crypto) return;

    setCryptoStatus((prev) => ({
      ...prev,
      backupRestoreInFlight: true,
      lastBackupRestoreError: undefined,
    }));
    setBackupRestoreState({ status: BackupProgressStatus.Fetching });

    try {
      await restoreKeyBackup({
        mx,
        crypto,
        onProgress(progress) {
          setRestoreProgress(progress);
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown backup restore error.';
      setCryptoStatus((prev) => ({
        ...prev,
        backupRestoreInFlight: false,
        lastBackupRestoreError: message,
      }));
      return;
    }

    setCryptoStatus((prev) => ({
      ...prev,
      backupRestoreInFlight: false,
      lastBackupRestoreError: undefined,
    }));
  }, [mx, setBackupRestoreState, setCryptoStatus, setRestoreProgress]);

  const reconcile = useCallback(async () => {
    if (reconcileInFlightRef.current) {
      reconcileQueuedRef.current = true;
      return;
    }

    const crypto = mx.getCrypto();
    if (!crypto) {
      setCryptoStatus(defaultCryptoRecoveryStatus);
      return;
    }

    reconcileInFlightRef.current = true;

    try {
      let nextStatus = await getCryptoRecoveryStatus(mx, crypto);

      if (nextStatus.keyBackupInfoKnown && !nextStatus.backupDecryptionKeyCached) {
        let loadedBackupKey = false;
        try {
          await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
          // With backup turned off, keep the key for restoring but don't upload.
          if (!isKeyBackupDisabled(mx)) await crypto.checkKeyBackupAndEnable();
          loadedBackupKey = true;
        } catch (_error) {
          loadedBackupKey = false;
        }
        nextStatus = await getCryptoRecoveryStatus(mx, crypto);
        if (!loadedBackupKey && nextStatus.backupDecryptionKeyCached) {
          restoreAttemptedForUsableCycleRef.current = false;
        }
      }

      const backupInfo = await crypto.getKeyBackupInfo();
      const backupUsable = backupInfoTrusted(
        backupInfo,
        nextStatus.keyBackupTrusted,
        nextStatus.backupDecryptionKeyCached
      );

      setCryptoStatus((prev) => ({
        ...nextStatus,
        backupRestoreInFlight: prev.backupRestoreInFlight,
        lastBackupRestoreError: prev.lastBackupRestoreError,
      }));

      if (!backupUsable) {
        restoreAttemptedForUsableCycleRef.current = false;
        return;
      }

      if (restoreAttemptedForUsableCycleRef.current) return;
      restoreAttemptedForUsableCycleRef.current = true;
      // Already restored this backup version on an earlier start: missing keys
      // are fetched per session by the SDK when a message fails to decrypt.
      if (isBackupRestored(mx, backupInfo)) return;
      await runRestore();

      const refreshedStatus = await getCryptoRecoveryStatus(mx, crypto);
      setCryptoStatus((prev) => ({
        ...refreshedStatus,
        backupRestoreInFlight: false,
        lastBackupRestoreError: prev.lastBackupRestoreError,
      }));
    } finally {
      reconcileInFlightRef.current = false;
      if (reconcileQueuedRef.current) {
        reconcileQueuedRef.current = false;
        reconcile().catch(() => undefined);
      }
    }
  }, [mx, runRestore, setCryptoStatus]);

  useEffect(() => {
    reconcile().catch(() => undefined);
  }, [reconcile]);

  useEffect(() => {
    const handleCryptoChange: CryptoEventHandlerMap[CryptoEvent.KeyBackupStatus] = () => {
      reconcile().catch(() => undefined);
    };
    const handleKeyBackupFailed: CryptoEventHandlerMap[CryptoEvent.KeyBackupFailed] = () => {
      reconcile().catch(() => undefined);
    };
    const handleKeyBackupCached: CryptoEventHandlerMap[CryptoEvent.KeyBackupDecryptionKeyCached] =
      () => {
        reconcile().catch(() => undefined);
      };
    const handleKeysChanged: CryptoEventHandlerMap[CryptoEvent.KeysChanged] = () => {
      reconcile().catch(() => undefined);
    };

    mx.on(CryptoEvent.KeyBackupStatus, handleCryptoChange);
    mx.on(CryptoEvent.KeyBackupFailed, handleKeyBackupFailed);
    mx.on(CryptoEvent.KeyBackupDecryptionKeyCached, handleKeyBackupCached);
    mx.on(CryptoEvent.KeysChanged, handleKeysChanged);

    return () => {
      mx.removeListener(CryptoEvent.KeyBackupStatus, handleCryptoChange);
      mx.removeListener(CryptoEvent.KeyBackupFailed, handleKeyBackupFailed);
      mx.removeListener(CryptoEvent.KeyBackupDecryptionKeyCached, handleKeyBackupCached);
      mx.removeListener(CryptoEvent.KeysChanged, handleKeysChanged);
    };
  }, [mx, reconcile]);

  useEffect(() => {
    if (!cryptoStatus.backupRestoreInFlight) {
      setBackupRestoreState({ status: BackupProgressStatus.Idle });
    }
  }, [cryptoStatus.backupRestoreInFlight, setBackupRestoreState]);

  return null;
}
