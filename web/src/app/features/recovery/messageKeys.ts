import { KeyBackup, PartialBackupRestore, Session } from '../../../backend/protocol.gen';
import { deviceVerification } from './recoveryNeed';

export type MessageKeysStatus = 'waiting' | 'loading' | 'stalled' | 'failed';

export const IDENTITY_REPLACED_NOTICE =
  'Your identity was reset on another device. Verify this device again.';

export const messageKeysStatus = (
  session:
    | (Pick<Session, 'verified' | 'recovery'> & Partial<Pick<Session, 'verificationError'>>)
    | undefined,
  backup:
    | Pick<KeyBackup, 'state' | 'restore' | 'restoreFailed' | 'backupAvailable' | 'recoveryError'>
    | undefined,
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
  if (available && backup.restoreFailed) return 'failed';
  if (
    backup?.restore ||
    backup?.state === 'enabling' ||
    backup?.state === 'downloading' ||
    backup?.state === 'resuming'
  ) {
    return stalled ? 'stalled' : 'loading';
  }
  if (session.recovery === 'incomplete' && available) {
    return stalled ? 'stalled' : 'waiting';
  }
  return undefined;
};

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
      return 'This device is verified. Loading message keys is taking longer than expected.';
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
