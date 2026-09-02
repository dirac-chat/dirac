import { MatrixClient } from 'matrix-js-sdk';
import { CryptoApi, ImportRoomKeyProgressData, KeyBackupInfo } from 'matrix-js-sdk/lib/crypto-api';

// A full key-backup restore downloads every backed-up session and pushes each
// through the crypto store. It is only worth doing once per backup version:
// afterward the SDK's per-session downloader fetches any key that is missing
// when a message fails to decrypt. Without this record the client restored the
// whole backup on every start (the in-memory "attempted" flag reset with the
// page), which for a large backup meant thousands of already-known keys
// imported and rejected per boot, and a matching flood of Rust warnings.
//
// The record lives in localStorage, which logout clears along with everything
// else, so a fresh login restores again. It is keyed by user id in case a
// storage is ever shared.

const KEY_PREFIX = 'dirac_key_backup_restored:';

const recordKey = (mx: MatrixClient): string | undefined => {
  const userId = mx.getUserId();
  return userId ? `${KEY_PREFIX}${userId}` : undefined;
};

export const getRestoredBackupVersion = (mx: MatrixClient): string | undefined => {
  const key = recordKey(mx);
  if (!key) return undefined;
  try {
    return localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
};

export const markBackupRestored = (mx: MatrixClient, version: string | undefined): void => {
  const key = recordKey(mx);
  if (!key || !version) return;
  try {
    localStorage.setItem(key, version);
  } catch {
    // storage unavailable: the next start restores again, as before
  }
};

// True when the backup that exists on the server is the one already restored.
export const isBackupRestored = (mx: MatrixClient, backupInfo: KeyBackupInfo | null): boolean =>
  !!backupInfo?.version && getRestoredBackupVersion(mx) === backupInfo.version;

type RestoreOptions = {
  mx: MatrixClient;
  crypto: CryptoApi;
  onProgress?: (progress: ImportRoomKeyProgressData) => void;
};

const inFlight = new WeakMap<CryptoApi, Promise<void>>();

// The SDK restores whichever version the cached decryption key belongs to,
// which is not necessarily the server's current backup (another device may
// have created a newer one while this device still holds the old key). Only a
// restore of the current version, with the matching key, may be recorded:
// that is also the state in which the SDK's per-session downloader is active,
// so skipping later full restores is safe. A restore that imported nothing
// from a non-empty backup is a failed one and stays unrecorded.
const restoredCurrentBackup = async (
  crypto: CryptoApi,
  backupInfo: KeyBackupInfo | null,
  imported: number,
  total: number
): Promise<string | undefined> => {
  const version = backupInfo?.version;
  if (!backupInfo || !version) return undefined;
  if (total > 0 && imported === 0) return undefined;
  const trust = await crypto.isKeyBackupTrusted(backupInfo);
  if (!trust.matchesDecryptionKey) return undefined;
  const active = await crypto.getActiveSessionBackupVersion();
  return active === version ? version : undefined;
};

// Runs a full restore and records the restored version when it was the
// current backup and the import succeeded. Concurrent callers share one
// restore instead of importing the backup twice; only the first caller's
// progress callback is wired.
export const restoreKeyBackupOnce = async ({ mx, crypto, onProgress }: RestoreOptions) => {
  const existing = inFlight.get(crypto);
  if (existing) {
    await existing;
    return;
  }

  const run = (async () => {
    const backupInfo = await crypto.getKeyBackupInfo();
    const { imported, total } = await crypto.restoreKeyBackup({
      progressCallback(progress) {
        onProgress?.(progress);
      },
    });
    markBackupRestored(mx, await restoredCurrentBackup(crypto, backupInfo, imported, total));
  })();
  inFlight.set(crypto, run);
  try {
    await run;
  } finally {
    if (inFlight.get(crypto) === run) inFlight.delete(crypto);
  }
};
