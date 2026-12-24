import { KeyBackup, Session } from '../../../backend/protocol.gen';

/** Why encrypted messages may be lost with this device's keys, if they may. */
export type LogoutLoss = 'unverified' | 'noRecovery' | 'backupOff' | 'keysNotSaved';

/** What logging out would lose while `waiting` keys are not in the backup. */
export const keysNotSavedText = (waiting: number): string => {
  let keys = 'Some keys of your encrypted messages have';
  if (waiting === 1) keys = '1 key of your encrypted messages has';
  if (waiting > 1) keys = `${waiting} keys of your encrypted messages have`;
  return `${keys} not reached your message backup yet. If you log out now, you may lose access to these messages. Dirac keeps saving them while it is open.`;
};

/**
 * What the account's encrypted messages depend on after this device is gone:
 * recovery, which this device may not have opened or the account may not have
 * at all, and a message backup that holds the keys this device has. `backupOff`
 * is the user's choice about the backup, `undefined` while it is not known.
 * What is not known yet is not told as a loss.
 */
export const logoutLoss = (
  session: Pick<Session, 'recovery'> | undefined,
  backup: Pick<KeyBackup, 'waiting' | 'uploadFailed' | 'backupAvailable'> | undefined,
  backupOff: boolean | undefined
): LogoutLoss | undefined => {
  if (session?.recovery === 'incomplete') return 'unverified';
  if (session?.recovery === 'disabled') return 'noRecovery';
  if (session?.recovery !== 'enabled') return undefined;
  if (backupOff || backup?.backupAvailable === false) return 'backupOff';
  if (backup && (backup.uploadFailed || backup.waiting > 0)) return 'keysNotSaved';
  return undefined;
};
