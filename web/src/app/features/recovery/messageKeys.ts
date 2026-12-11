import { KeyBackup, PartialBackupRestore, Session } from '../../../backend/protocol.gen';
import { deviceVerification } from './recoveryNeed';

/**
 * `waiting` and `loading` pass by themselves, however long they take.
 * `stalled` (the key of the backup did not come) and `failed` need the user.
 */
export type MessageKeysStatus = 'waiting' | 'loading' | 'stalled' | 'failed';

export const IDENTITY_REPLACED_NOTICE =
  'Your identity was reset on another device. Verify this device again.';

type KeysSession =
  | (Pick<Session, 'verified' | 'recovery'> & Partial<Pick<Session, 'verificationError'>>)
  | undefined;
type KeysBackup =
  | (Pick<KeyBackup, 'state' | 'restore' | 'restoreFailed' | 'backupAvailable' | 'recoveryError'> &
      Partial<Pick<KeyBackup, 'restored' | 'recovering'>>)
  | undefined;

/**
 * This device lacks the key that opens the message backup. The key comes from
 * another device by itself, or from the Recovery Key.
 */
export const backupKeyMissing = (
  session: KeysSession,
  backup: KeysBackup,
  backupOff = false
): boolean =>
  !!session &&
  deviceVerification(session) === true &&
  session.recovery === 'incomplete' &&
  !backupOff &&
  !!backup &&
  backup.backupAvailable !== false &&
  !backup.recovering &&
  !backup.restore &&
  (backup.state === 'enabled' ? !backup.restored : backup.backupAvailable === true);

/**
 * Once a backup was restored to its end in this sign-in (`restored`), loading
 * never shows again: what is fetched later is fetched silently. `stalled` says
 * that the key of the backup has been missing for too long; time alone never
 * makes a slow download one.
 */
export const messageKeysStatus = (
  session: KeysSession,
  backup: KeysBackup,
  stalled = false,
  backupOff = false
): MessageKeysStatus | undefined => {
  if (
    !session ||
    deviceVerification(session) !== true ||
    backupOff ||
    !backup ||
    backup.backupAvailable === false
  )
    return undefined;
  const available = backup.backupAvailable === true || backup.state === 'enabled';
  if (available && backup.recoveryError) return 'failed';
  const missing = backupKeyMissing(session, backup, backupOff);
  if (missing && stalled) return 'stalled';
  if (backup.restored) return undefined;
  if (available && backup.restoreFailed) return 'failed';
  if (
    backup.restore ||
    backup.state === 'enabling' ||
    backup.state === 'downloading' ||
    backup.state === 'resuming'
  )
    return 'loading';
  // The backup's key is here or on its way, and the restore has not begun.
  if (missing || (available && (backup.recovering || backup.state === 'unknown'))) return 'waiting';
  return undefined;
};

/** Whether the keys need something only the user can do: all the rail points to. */
export const messageKeysNeedUser = (status: MessageKeysStatus | undefined): boolean =>
  status === 'stalled' || status === 'failed';

export const messageKeysDescription = (
  state: MessageKeysStatus | undefined,
  error?: string,
  partial?: PartialBackupRestore
): string => {
  switch (state) {
    case 'waiting':
      return 'This device is verified. Waiting for the keys needed to read your messages.';
    case 'loading':
      return 'This device is verified. Message keys are still loading.';
    case 'stalled':
      return 'This device is verified, but the key to your message backup has not arrived. Enter your Recovery Key to read your older messages.';
    case 'failed':
      return error
        ? `This device is verified. ${error}`
        : partial
        ? `This device is verified. ${partial.failed} of ${partial.total} message keys could not be loaded.`
        : 'This device is verified. Some message keys could not be loaded.';
    default:
      return 'This device is verified.';
  }
};
