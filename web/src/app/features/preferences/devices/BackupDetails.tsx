import React, { useState } from 'react';
import { Box, Text } from 'folds';
import type { RestoredBackup } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useSessionVerification } from '../../../../backend/hooks';
import { BackupProgress } from '../../recovery/BackupProgress';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { deviceVerification } from '../../recovery/recoveryNeed';
import { Act, PlainValue } from '../controls';
import { Row } from '../rows';
import { Backup } from '../useEncryption';
import { Problem, reasonOf, useAct } from '../useAct';

const counted = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

const restoredWords = ({ total, imported, skipped, failed }: RestoredBackup): string => {
  const read = counted(imported + skipped, 'key', 'keys');
  const words = `Restored ${read} of the ${total.toLocaleString()} in the backup: ${imported.toLocaleString()} new, ${skipped.toLocaleString()} already on this device.`;
  return failed === 0 ? words : `${words} ${counted(failed, 'key', 'keys')} could not be read.`;
};

/** Everything about the message backup, and what can be done with it. */
export function BackupDetails({
  backup,
  onDelete,
  onClose,
}: {
  backup: Backup;
  onDelete: () => void;
  onClose: () => void;
}) {
  const command = useCommand();
  const session = useSessionVerification(useAccount());
  const { info, stream, failed, error } = backup;
  const restoring = useAct();
  const [restored, setRestored] = useState<RestoredBackup>();
  const restore = () =>
    restoring.run(async () => {
      setRestored(undefined);
      setRestored(await command('crypto.restoreBackup', {}));
    });
  const trust: string[] = [];
  if (info?.version) {
    if (info.keyMatches === null) trust.push('This device does not hold its key yet.');
    else if (info.keyMatches) trust.push('This device holds its key.');
    else trust.push('This device holds another key, which does not open it.');
    if (info.trusted !== null) {
      trust.push(
        info.trusted
          ? 'It is signed by your account.'
          : 'It is not signed by your account or by a verified device of yours.'
      );
    }
    if (deviceVerification(session) === false) {
      trust.push('This device is not verified. Verify it before you rely on the backup.');
    }
  }
  return (
    <RecoveryDialog title="Message Backup" onClose={onClose} testId="message-backup">
      <Box direction="Column">
        <Row title="Version">
          <PlainValue>{info?.version ?? 'None'}</PlainValue>
        </Row>
        <Row title="Message keys in it">
          <PlainValue>{info?.count?.toLocaleString() ?? 'Not known'}</PlainValue>
        </Row>
        {trust.length > 0 && (
          <Text size="T300" priority="300">
            {trust.join(' ')}
          </Text>
        )}
      </Box>
      {failed && (
        <Problem>{`Could not read the backup from the homeserver: ${reasonOf(error)}`}</Problem>
      )}
      {stream?.uploadFailed && (
        <Text size="T300">Some keys could not be backed up. They are tried again later.</Text>
      )}
      {stream?.restore && <BackupProgress {...stream.restore} />}
      {restored && (
        <Text size="T300" role="status">
          {restoredWords(restored)}
        </Text>
      )}
      <Problem>{restoring.problem}</Problem>
      <Box gap="200" justifyContent="End" wrap="Wrap">
        {info?.version && (
          <Act tone="Critical" onClick={onDelete}>
            Delete…
          </Act>
        )}
        {info?.keyMatches && (
          <Act busy={restoring.busy || !!stream?.restore} onClick={restore}>
            Restore to this device
          </Act>
        )}
      </Box>
    </RecoveryDialog>
  );
}
