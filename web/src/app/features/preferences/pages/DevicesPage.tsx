import React, { useState } from 'react';
import { Icons } from 'folds';
import type { QrLoginSupport } from '../../../../backend/protocol.gen';
import {
  useAccount,
  useCommand,
  useSessionVerification,
  useSignIn,
  useStreamValue,
} from '../../../../backend/hooks';
import { useKeptRead } from '../../../hooks/useKeptRead';
import {
  ChangeRecoveryKey,
  DamagedIdentityNotice,
  DeleteMessageBackup,
  FinishReset,
  ResetIdentity,
  ResetProgressNotice,
  SetUpMessageBackup,
  SetUpRecovery,
  UnverifiedNotice,
  VerifyWithRecovery,
} from '../../recovery/RecoveryDialogs';
import { deviceVerification } from '../../recovery/recoveryNeed';
import { LinkNewDevice } from '../../qr-sign-in/LinkNewDevice';
import { useCanScan } from '../../verification/qr';
import type { PageProps } from '../SettingsPlace';
import { Act, Choice, Opens } from '../controls';
import { BackupDetails } from '../devices/BackupDetails';
import { DeviceList } from '../devices/DeviceList';
import { ExportKeys, ImportKeys } from '../devices/KeyFile';
import { Row, Section, StateIcon } from '../rows';
import { Backup, Encryption, useEncryption, useMessageBackup } from '../useEncryption';
import { Problem, useAct } from '../useAct';

/**
 * The dialog that is open. It is the page's own, and never follows from what
 * the account needs just now: a new Recovery Key shows until it is saved,
 * however the account stands meanwhile.
 */
type Open =
  | 'verify'
  | 'keys'
  | 'unverified'
  | 'damaged'
  | 'setUp'
  | 'change'
  | 'reset'
  | 'finish'
  | 'backup'
  | 'deleteBackup'
  | 'setUpBackup'
  | 'export'
  | 'import';

function Dialogs({
  open,
  backup,
  show,
}: {
  open?: Open;
  backup: Backup;
  show: (next?: Open) => void;
}) {
  const close = () => show(undefined);
  /** What a dialog about the backup changed shows at once. */
  const closeBackup = () => {
    close();
    backup.refresh().catch(() => undefined);
  };
  switch (open) {
    case 'verify':
      return <VerifyWithRecovery onClose={close} />;
    case 'keys':
      return <VerifyWithRecovery recoverKeys onClose={close} />;
    case 'unverified':
      return <UnverifiedNotice onClose={close} />;
    case 'damaged':
      return <DamagedIdentityNotice onClose={close} />;
    case 'setUp':
      return <SetUpRecovery onClose={close} />;
    case 'change':
      return <ChangeRecoveryKey onClose={close} />;
    case 'reset':
      return <ResetIdentity onClose={close} />;
    case 'finish':
      return <FinishReset onClose={close} />;
    case 'backup':
      return (
        <BackupDetails
          backup={backup}
          onDelete={() => show('deleteBackup')}
          onClose={closeBackup}
        />
      );
    case 'deleteBackup':
      return <DeleteMessageBackup onClose={closeBackup} />;
    case 'setUpBackup':
      return <SetUpMessageBackup onClose={closeBackup} />;
    case 'export':
      return <ExportKeys onClose={close} />;
    case 'import':
      return <ImportKeys onClose={close} />;
    default:
      return null;
  }
}

type RowProps = { encryption: Encryption; show: (next: Open) => void };

function VerifiedRow({ encryption, show }: RowProps) {
  const command = useCommand();
  const { session, standing, need, checking, keysWanted } = encryption;
  const looking = useAct();
  const { good, title, note } = standing;
  return (
    <Row
      s="verified"
      before={<StateIcon good={good} icon={good === false ? Icons.Warning : Icons.ShieldUser} />}
      title={title}
      note={note}
      under={
        (looking.problem || session?.resetProgress) && (
          <>
            <Problem>{looking.problem}</Problem>
            {session?.resetProgress && (
              <ResetProgressNotice
                progress={session.resetProgress}
                resetId={session.resetId}
                onFinish={() => show('finish')}
                onReset={() => show('reset')}
              />
            )}
          </>
        )
      }
    >
      {session?.verificationError && (
        <Act
          icon={Icons.Reload}
          busy={looking.busy || checking}
          onClick={() => looking.run(() => command('devices.refresh', {}))}
        >
          Try again
        </Act>
      )}
      {(need === 'verify' || need === 'unverified') && (
        <Act
          tone="Primary"
          label="Verify this device"
          onClick={() => show(need === 'verify' ? 'verify' : 'unverified')}
        >
          Verify
        </Act>
      )}
      {need === 'damaged' && (
        <Act tone="Critical" onClick={() => show('damaged')}>
          Reset…
        </Act>
      )}
      {keysWanted && (
        <Act tone="Primary" onClick={() => show('keys')}>
          Enter Recovery Key
        </Act>
      )}
    </Row>
  );
}

function RecoveryRow({ encryption, show }: RowProps) {
  const { session, need } = encryption;
  const recovery = session?.recovery ?? 'unknown';
  const set = recovery === 'enabled' || recovery === 'incomplete';
  const ready = deviceVerification(useSessionVerification(useAccount())) !== undefined;
  let title = 'Recovery key';
  let note: string | undefined = 'Checking whether there is one.';
  if (set) {
    title = 'Recovery key is set up';
    note = 'It opens your messages on a new device when no other one is at hand.';
  } else if (recovery === 'disabled') {
    title = 'No recovery key yet';
    note = 'Without one, losing your devices loses your encrypted messages.';
  }
  return (
    <Row
      s="recovery"
      before={<StateIcon good={recovery === 'unknown' ? undefined : set} icon={Icons.Lock} />}
      title={title}
      note={note}
    >
      {need === 'setup' && (
        <Act tone="Primary" label="Set up a recovery key" onClick={() => show('setUp')}>
          Set up
        </Act>
      )}
      {ready && !session?.resetProgress && (
        <Opens label="Recovery key" shown="Change" minWidth={280}>
          {(close) => (
            <>
              {recovery === 'enabled' && (
                <Choice
                  option={{
                    value: 'change',
                    label: 'Replace the recovery key…',
                    note: 'The old one works until you have saved the new one.',
                  }}
                  chosen={false}
                  onChoose={() => {
                    close();
                    show('change');
                  }}
                />
              )}
              <Choice
                option={{
                  value: 'reset',
                  label: 'Reset your identity…',
                  note: 'Only if you lost the key and every verified device.',
                }}
                chosen={false}
                onChoose={() => {
                  close();
                  show('reset');
                }}
              />
            </>
          )}
        </Opens>
      )}
    </Row>
  );
}

const counted = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? 'message key' : 'message keys'}`;

function BackupRow({ encryption, backup, show }: RowProps & { backup: Backup }) {
  const { stream, info, failed } = backup;
  const recovery = encryption.session?.recovery;
  const there = info ? info.version !== null : stream?.backupAvailable;
  const unfinished = info?.setupUnfinished === true;
  let title = 'Message key backup';
  let note: string | undefined = failed
    ? 'Dirac could not read it from your homeserver.'
    : 'Reading it from your homeserver.';
  let good: boolean | undefined;
  if (there && unfinished) {
    title = 'The message backup is not finished';
    note = 'Its key is not with your recovery yet: a new device could not open it.';
    good = false;
  } else if (there) {
    title = 'Message keys are backed up';
    good = !stream?.uploadFailed;
    if (stream?.uploadFailed)
      note = 'Some keys could not be backed up. They are tried again later.';
    else if (stream?.waiting) note = `Backing up ${counted(stream.waiting)}.`;
    else note = info?.count === null || !info ? undefined : `${counted(info.count)} in it.`;
  } else if (there === false) {
    title = 'Message keys are not backed up';
    note =
      recovery === 'disabled'
        ? 'Starts with the recovery key.'
        : 'A new device can then not read your older messages.';
    good = false;
  }
  return (
    <Row
      s="backup"
      before={<StateIcon good={good} icon={Icons.Server} />}
      title={title}
      note={note}
    >
      {(there === false || unfinished) && recovery === 'enabled' && (
        <Act tone="Primary" label="Set up the message backup" onClick={() => show('setUpBackup')}>
          {unfinished ? 'Finish' : 'Set up'}
        </Act>
      )}
      {(there || failed) && (
        <Act label="Details of the message backup" onClick={() => show('backup')}>
          Details
        </Act>
      )}
    </Row>
  );
}

function EncryptionSection() {
  const encryption = useEncryption();
  const backup = useMessageBackup();
  const [open, show] = useState<Open>();
  return (
    <Section title="Encryption" note="What keeps your messages readable to you alone.">
      <VerifiedRow encryption={encryption} show={show} />
      <RecoveryRow encryption={encryption} show={show} />
      <BackupRow encryption={encryption} backup={backup} show={show} />
      <Row s="keyFile" before={<StateIcon icon={Icons.File} />}>
        <Act icon={Icons.Download} label="Export message keys" onClick={() => show('export')}>
          Export
        </Act>
        <Act label="Import message keys" onClick={() => show('import')}>
          Import
        </Act>
      </Row>
      <Dialogs open={open} backup={backup} show={show} />
    </Section>
  );
}

/** Offered only where the homeserver takes a sign-in with a QR code. */
function LinkDevice() {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const canScan = useCanScan();
  const verified = deviceVerification(useSessionVerification(account));
  const [linking, setLinking] = useState(false);
  const { data: support } = useKeptRead<QrLoginSupport | null>({
    view: [account, signIn ?? null, 'link-support'],
    revision: verified ?? null,
    enabled: verified !== undefined,
    read: () => command('devices.linkSupport', {}),
  });
  return (
    <>
      {support && (support.show || canScan) && (
        <Row s="linkDevice">
          <Act icon={Icons.Plus} onClick={() => setLinking(true)}>
            Link a device
          </Act>
        </Row>
      )}
      {linking && support && (
        <LinkNewDevice support={support} canScan={canScan} onClose={() => setLinking(false)} />
      )}
    </>
  );
}

/** How an account's messages stay readable, and where it is signed in. */
export function DevicesPage({ who }: PageProps) {
  const list = useStreamValue('devices', {}, who.account);
  return (
    <>
      <EncryptionSection />
      <Section
        title="Signed-in devices"
        note={
          list && list.devices.length > 0
            ? `${list.devices.length} for ${who.account}`
            : who.account
        }
      >
        <LinkDevice />
        <DeviceList />
      </Section>
    </>
  );
}
