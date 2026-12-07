import { KeyBackup, Session } from '../../../backend/protocol.gen';

export type MessageKeysStatus = 'waiting' | 'loading' | 'stalled' | 'failed';

export const messageKeysStatus = (
  session: Pick<Session, 'verified' | 'recovery'> | undefined,
  backup: Pick<KeyBackup, 'state' | 'restore' | 'restoreFailed'> | undefined,
  stalled = false
): MessageKeysStatus | undefined => {
  if (!session?.verified) return undefined;
  if (backup?.restoreFailed && (backup.state === 'enabled' || session.recovery === 'incomplete')) {
    return 'failed';
  }
  if (
    backup?.restore ||
    backup?.state === 'enabling' ||
    backup?.state === 'downloading' ||
    backup?.state === 'resuming'
  ) {
    return stalled ? 'stalled' : 'loading';
  }
  if (session.recovery === 'incomplete') return stalled ? 'stalled' : 'waiting';
  return undefined;
};

export const messageKeysDescription = (state: MessageKeysStatus | undefined): string => {
  switch (state) {
    case 'waiting':
      return 'This device is verified. Waiting for the keys needed to read your messages.';
    case 'loading':
      return 'This device is verified. Message keys are still loading.';
    case 'stalled':
      return 'This device is verified. Loading message keys is taking longer than expected.';
    case 'failed':
      return 'This device is verified. Some message keys could not be loaded.';
    default:
      return 'This device is verified.';
  }
};
