export type CryptoRecoveryStatus = {
  crossSigningPublicKeysPresent: boolean;
  crossSigningReady: boolean | undefined;
  currentDeviceVerified: boolean | undefined;
  secretStorageDefaultKeyPresent: boolean;
  keyBackupInfoKnown: boolean;
  keyBackupTrusted: boolean | undefined;
  backupDecryptionKeyCached: boolean | undefined;
  backupRestoreInFlight: boolean;
  lastBackupRestoreError?: string;
};

export type ManualRecoveryResult = {
  verified: boolean;
  backupKeyLoaded: boolean;
  restoreAttempted: boolean;
  restoreError?: string;
};
