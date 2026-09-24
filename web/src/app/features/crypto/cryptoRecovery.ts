import { MatrixClient } from 'matrix-js-sdk';
import { CryptoApi, ImportRoomKeyProgressData, KeyBackupInfo } from 'matrix-js-sdk/lib/crypto-api';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { storePrivateKey } from '../../../client/secretStorageKeys';
import { CryptoRecoveryStatus, ManualRecoveryResult } from './types';
import { assertSecureWebCrypto } from '../../utils/webCrypto';
import { restoreKeyBackupOnce } from './keyBackupRestoreRecord';
import { isKeyBackupDisabled } from './keyBackupPreference';

export const backupInfoTrusted = (
  backupInfo: KeyBackupInfo | null,
  trusted: boolean | undefined,
  decryptionKeyCached: boolean | undefined
): boolean => !!backupInfo && !!trusted && !!decryptionKeyCached;

export const getCrossSigningPublicKeysPresent = (mx: MatrixClient): boolean =>
  !!mx.getAccountData(AccountDataEvent.CrossSigningMaster) &&
  !!mx.getAccountData(AccountDataEvent.CrossSigningSelf as any) &&
  !!mx.getAccountData(AccountDataEvent.CrossSigningUser as any);

export const getSecretStorageDefaultKeyPresent = (mx: MatrixClient): boolean =>
  !!mx.getAccountData(AccountDataEvent.SecretStorageDefaultKey)?.getContent<{ key?: string }>().key;

export const getCryptoRecoveryStatus = async (
  mx: MatrixClient,
  crypto: CryptoApi
): Promise<CryptoRecoveryStatus> => {
  const crossSigningPublicKeysPresent = getCrossSigningPublicKeysPresent(mx);
  const secretStorageStatus = await crypto.getSecretStorageStatus();
  const crossSigningStatus = await crypto.getCrossSigningStatus();
  const backupInfo = await crypto.getKeyBackupInfo();
  const backupTrusted = backupInfo ? await crypto.isKeyBackupTrusted(backupInfo) : undefined;
  const backupDecryptionKeyCached = !!(await crypto.getSessionBackupPrivateKey());

  let currentDeviceVerified: boolean | undefined;
  const userId = mx.getUserId();
  const deviceId = mx.getDeviceId();
  if (userId && deviceId) {
    const deviceStatus = await crypto.getDeviceVerificationStatus(userId, deviceId);
    currentDeviceVerified = deviceStatus?.crossSigningVerified;
  }

  return {
    crossSigningPublicKeysPresent,
    crossSigningReady:
      crossSigningStatus.publicKeysOnDevice &&
      (crossSigningStatus.privateKeysInSecretStorage ||
        crossSigningStatus.privateKeysCachedLocally.masterKey),
    currentDeviceVerified,
    secretStorageDefaultKeyPresent:
      !!secretStorageStatus.defaultKeyId || getSecretStorageDefaultKeyPresent(mx),
    keyBackupInfoKnown: !!backupInfo,
    keyBackupTrusted:
      backupTrusted && (backupTrusted.matchesDecryptionKey || backupTrusted.trusted),
    backupDecryptionKeyCached,
    backupRestoreInFlight: false,
  };
};

type RestoreKeyBackupOptions = {
  mx: MatrixClient;
  crypto: CryptoApi;
  onProgress: (progress: ImportRoomKeyProgressData) => void;
};

// Full restore through the shared helper, which records the restored version so
// the start-up reconciler can skip it later. Manual recovery always restores.
export const restoreKeyBackup = async ({ mx, crypto, onProgress }: RestoreKeyBackupOptions) => {
  await restoreKeyBackupOnce({ mx, crypto, onProgress });
};

type ManualRecoveryOptions = {
  mx: MatrixClient;
  secretStorageKeyId: string;
  recoveryKey: Uint8Array;
  onProgress: (progress: ImportRoomKeyProgressData) => void;
};

export const runManualCryptoRecovery = async ({
  mx,
  secretStorageKeyId,
  recoveryKey,
  onProgress,
}: ManualRecoveryOptions): Promise<ManualRecoveryResult> => {
  assertSecureWebCrypto();

  const crypto = mx.getCrypto();
  if (!crypto) {
    throw new Error('Unexpected Error! Crypto object not found.');
  }

  storePrivateKey(secretStorageKeyId, recoveryKey);

  await crypto.bootstrapCrossSigning({});
  await crypto.bootstrapSecretStorage({});
  await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
  // With backup turned off, keep the key for restoring but don't upload.
  if (!isKeyBackupDisabled(mx)) await crypto.checkKeyBackupAndEnable();

  try {
    await restoreKeyBackup({ mx, crypto, onProgress });
    return {
      verified: true,
      backupKeyLoaded: true,
      restoreAttempted: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown backup restore error.';
    return {
      verified: true,
      backupKeyLoaded: true,
      restoreAttempted: true,
      restoreError: message,
    };
  }
};
