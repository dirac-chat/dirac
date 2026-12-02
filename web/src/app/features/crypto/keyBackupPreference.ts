import { MatrixClient } from 'matrix-js-sdk';

import { BACKUP_DISABLED_EVENT, KEY_BACKUP_EVENT, backupTurnedOff } from '../recovery/backupChoice';

// The user's cross-client key backup preference (`m.key_backup`, Matrix v1.19).
// Clients must honor an explicit `enabled: false`, and must record `true` when
// the user turns backup on. Anything else means no preference.

export const isKeyBackupDisabled = (mx: MatrixClient): boolean =>
  backupTurnedOff(
    mx.getAccountData(KEY_BACKUP_EVENT)?.getContent(),
    mx.getAccountData(BACKUP_DISABLED_EVENT)?.getContent()
  );

export const recordKeyBackupEnabled = async (mx: MatrixClient): Promise<void> => {
  await mx.setAccountData('m.key_backup', { enabled: true });
};
