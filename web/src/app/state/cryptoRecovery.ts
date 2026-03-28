import { atom } from 'jotai';
import { CryptoRecoveryStatus } from '../features/crypto/types';

export const defaultCryptoRecoveryStatus: CryptoRecoveryStatus = {
  crossSigningPublicKeysPresent: false,
  crossSigningReady: undefined,
  currentDeviceVerified: undefined,
  secretStorageDefaultKeyPresent: false,
  keyBackupInfoKnown: false,
  keyBackupTrusted: undefined,
  backupDecryptionKeyCached: undefined,
  backupRestoreInFlight: false,
};

export const cryptoRecoveryStatusAtom = atom<CryptoRecoveryStatus>(defaultCryptoRecoveryStatus);
