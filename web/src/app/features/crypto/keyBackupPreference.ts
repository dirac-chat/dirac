import { MatrixClient } from 'matrix-js-sdk';

// The user's cross-client key backup preference (`m.key_backup`, Matrix v1.19).
// Clients must honor an explicit `enabled: false`, and must record `true` when
// the user turns backup on. Anything else means no preference.

export const isKeyBackupDisabled = (mx: MatrixClient): boolean => {
  const enabled = mx.getAccountData('m.key_backup')?.getContent()?.enabled;
  if (typeof enabled === 'boolean') return !enabled;
  // MSC4287's unstable form, still written by older clients (opposite sense).
  return mx.getAccountData('m.org.matrix.custom.backup_disabled')?.getContent()?.disabled === true;
};

export const recordKeyBackupEnabled = async (mx: MatrixClient): Promise<void> => {
  await mx.setAccountData('m.key_backup', { enabled: true });
};
