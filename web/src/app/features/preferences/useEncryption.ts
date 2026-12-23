import { useMemo } from 'react';
import type { BackupInfo, KeyBackup, Session } from '../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useShownSessionVerification,
  useSignIn,
  useStreamValue,
} from '../../../backend/hooks';
import { useKeptRead } from '../../hooks/useKeptRead';
import {
  IDENTITY_REPLACED_NOTICE,
  MessageKeysStatus,
  messageKeysNeedUser,
} from '../recovery/messageKeys';
import { useMessageKeys } from '../recovery/MessageKeysProvider';
import { DAMAGED_IDENTITY_NOTICE } from '../recovery/RecoveryDialogs';
import { RecoveryNeed, deviceVerification, recoveryNeed } from '../recovery/recoveryNeed';

/** What the settings say of this device's verification, in a title and a line. */
export type Standing = { good?: boolean; title: string; note?: string };

type Keys = {
  status?: MessageKeysStatus;
  error?: string;
  partial?: { failed: number; total: number };
};

/** How the keys of older messages stand on a verified device. */
const keysNote = ({ status, error, partial }: Keys): string | undefined => {
  // A restore someone asked for can leave keys unread on a device that needs none.
  switch (status ?? (partial && 'failed')) {
    case 'waiting':
      return 'Waiting for the keys needed to read your messages.';
    case 'loading':
      return 'Message keys are still loading.';
    case 'stalled':
      return 'The key to your message backup has not arrived. Enter your Recovery Key to read your older messages.';
    case 'failed':
      if (error) return error;
      return partial
        ? `${partial.failed} of ${partial.total} message keys could not be loaded.`
        : 'Some message keys could not be loaded.';
    default:
      return undefined;
  }
};

type Verifying = Pick<
  Session,
  'verified' | 'verificationError' | 'identityDamaged' | 'identityReplaced'
>;

export const standingOf = (session: Verifying | undefined, keys: Keys): Standing => {
  if (session?.identityDamaged) {
    return {
      good: false,
      title: 'Your encryption identity is damaged',
      note: DAMAGED_IDENTITY_NOTICE,
    };
  }
  if (session?.verificationError) {
    return { title: 'This device', note: 'Dirac could not check whether it is verified.' };
  }
  const verified = deviceVerification(session);
  if (verified === undefined)
    return { title: 'This device', note: 'Checking whether it is verified.' };
  if (!verified) {
    return {
      good: false,
      title: 'This device is not verified',
      note: session?.identityReplaced
        ? IDENTITY_REPLACED_NOTICE
        : 'It cannot read older encrypted messages until you verify it.',
    };
  }
  return {
    good: !messageKeysNeedUser(keys.status),
    title: 'This device is verified',
    note: keysNote(keys),
  };
};

export type Encryption = {
  /** Undefined until the backend has said anything of this device. */
  session?: Session;
  standing: Standing;
  /** What the account wants of the user, as it was last read. */
  need?: RecoveryNeed;
  /** Whether this device is verified, as it was last read. */
  verified?: boolean;
  /** Whether what shows is being read again: it stays, and nothing acts on it meanwhile. */
  checking: boolean;
  /** This device lacks keys that the Recovery Key brings. */
  keysWanted: boolean;
};

export const useEncryption = (): Encryption => {
  const account = useAccount();
  const shown = useShownSessionVerification(account);
  const proven = useSessionVerification(account);
  const session = useStreamValue('session', {}, account);
  const keys = useMessageKeys();
  return useMemo(() => {
    const need = recoveryNeed(shown);
    const verified = deviceVerification(shown);
    return {
      session,
      standing: standingOf(shown, keys),
      need,
      verified,
      checking:
        (shown?.rechecking ?? false) ||
        need !== recoveryNeed(proven) ||
        verified !== deviceVerification(proven),
      keysWanted:
        verified === true && messageKeysNeedUser(keys.status) && shown?.recovery === 'incomplete',
    };
  }, [session, shown, proven, keys]);
};

export type Backup = {
  stream?: KeyBackup;
  info?: BackupInfo;
  /** Why the homeserver's backup could not be read, beside what is known. */
  failed: boolean;
  error: unknown;
  current: boolean;
  refresh: () => Promise<unknown>;
};

/** The account's message backup, as the homeserver has it and as this device uses it. */
export const useMessageBackup = (): Backup => {
  const account = useAccount();
  const signIn = useSignIn();
  const command = useCommand();
  const stream = useStreamValue('keyBackup', {}, account);
  const {
    data: info,
    current,
    error,
    refetch,
  } = useKeptRead({
    view: [account, signIn ?? null, 'message-backup'],
    revision: [stream?.state ?? null, stream?.backupAvailable ?? null],
    enabled: stream !== undefined,
    read: () => command('crypto.backupInfo', {}),
  });
  return { stream, info, current, failed: !!error, error, refresh: refetch };
};
