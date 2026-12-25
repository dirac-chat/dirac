import React, { useState } from 'react';
import { Icons } from 'folds';
import { useCommand, useStreamValue } from '../../../../backend/hooks';
import {
  ChangeRecoveryKey,
  DeleteMessageBackup,
  FinishReset,
  ResetIdentity,
  ResetProgressNotice,
  SetUpMessageBackup,
  SetUpRecovery,
  UnverifiedNotice,
  VerifyWithRecovery,
} from '../../recovery/RecoveryDialogs';
import { BackupProgress } from '../../recovery/BackupProgress';
import type { PageProps } from '../SettingsPlace';
import { Act, Choice, Opens } from '../controls';
import { BackupDetails } from '../devices/BackupDetails';
import { DeviceList } from '../devices/DeviceList';
import { ExportKeys, ImportKeys } from '../devices/KeyFile';
import { LinkDevice } from '../devices/LinkDevice';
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
      return <ResetIdentity onClose={close} onlyIfDamaged />;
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

/** Said beside what shows as it was last read. */
const CHECKING = 'Checking again…';

type RowProps = { encryption: Encryption; show: (next: Open) => void };

function VerifiedRow({ encryption, show }: RowProps) {
  const command = useCommand();
  const { session, standing, need, checking, keysWanted } = encryption;
  const looking = useAct();
  const { good, title } = standing;
  const note =
    checking && need ? [standing.note, CHECKING].filter(Boolean).join(' ') : standing.note;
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
          disabled={checking}
          onClick={() => show(need === 'verify' ? 'verify' : 'unverified')}
        >
          Verify
        </Act>
      )}
      {need === 'damaged' && (
        <Act tone="Critical" disabled={checking} onClick={() => show('damaged')}>
          Reset…
        </Act>
      )}
      {keysWanted && (
        <Act tone="Primary" disabled={checking} onClick={() => show('keys')}>
          Enter Recovery Key
        </Act>
      )}
    </Row>
  );
}

function RecoveryRow({ encryption, show }: RowProps) {
  const { session, need, verified, checking } = encryption;
  const recovery = session?.recovery ?? 'unknown';
  const set = recovery === 'enabled' || recovery === 'incomplete';
  let title = 'Recovery key';
  let note: string | undefined = 'Checking whether there is one.';
  if (set) {
    title = 'Recovery key is set up';
    note = undefined;
  } else if (recovery === 'disabled') {
    title = 'No recovery key yet';
    note =
      'Without a recovery key, you may lose access to encrypted messages if you lose all your devices.';
  }
  return (
    <Row
      s="recovery"
      before={<StateIcon good={recovery === 'unknown' ? undefined : set} icon={Icons.Lock} />}
      title={title}
      note={note}
    >
      {need === 'setup' && (
        <Act
          tone="Primary"
          label="Set up a recovery key"
          disabled={checking}
          onClick={() => show('setUp')}
        >
          Set up
        </Act>
      )}
      {verified !== undefined && (
        <Opens label="Recovery key" shown="Change" minWidth={280} disabled={checking}>
          {(close) => (
            <>
              {recovery === 'enabled' && (
                <Choice
                  option={{
                    value: 'change',
                    label: 'Replace the recovery key…',
                    note: 'The old one stops working.',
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
                  note: 'Try your Recovery Key, passphrase or a verified device first.',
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
    note = 'New devices can’t use this backup yet.';
    good = false;
  } else if (there) {
    title = 'Message key backup is on';
    good = !stream?.uploadFailed;
    if (stream?.uploadFailed) note = 'Some keys could not be backed up yet.';
    else if (stream?.waiting) note = `Backing up ${counted(stream.waiting)}.`;
    else note = info?.count === null || !info ? undefined : `${counted(info.count)} backed up.`;
  } else if (there === false) {
    title = 'Message keys are not backed up';
    note =
      recovery === 'disabled'
        ? 'Set up a recovery key first.'
        : 'New devices may need keys from another device or an exported file to read older encrypted messages.';
    good = false;
  }
  return (
    <Row
      s="backup"
      before={<StateIcon good={good} icon={Icons.Server} />}
      title={title}
      note={note}
      under={stream?.restore && <BackupProgress {...stream.restore} />}
    >
      {(there === false || unfinished) && recovery === 'enabled' && (
        <Act tone="Primary" label="Set up the message backup" onClick={() => show('setUpBackup')}>
          {unfinished ? 'Finish' : 'Set up'}
        </Act>
      )}
      {(there || failed) && (
        <Act
          label="Details of the message backup"
          onClick={() => {
            // Another device may have changed it since.
            backup.refresh().catch(() => undefined);
            show('backup');
          }}
        >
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
    <Section title="Encryption">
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
