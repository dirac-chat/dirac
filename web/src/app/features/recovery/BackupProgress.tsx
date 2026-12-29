import React from 'react';
import { Badge, Box, ProgressBar, Spinner, Text } from 'folds';
import type { RestoreProgress } from '../../../backend/protocol.gen';

const MARK = 'backup-restore-progress';

/** How many of the backup's message keys are on this device by now. */
export function BackupProgress({ total, done }: RestoreProgress) {
  // Nothing can be counted before the backup's keys are here.
  if (total === 0) {
    return (
      <Box alignItems="Center" gap="200" data-testid={MARK}>
        <Spinner size="50" variant="Secondary" fill="Soft" />
        <Text size="T200">Fetching the keys from the backup…</Text>
      </Box>
    );
  }
  return (
    <Box alignItems="Center" gap="200" data-testid={MARK}>
      <Badge variant="Secondary" fill="Solid" size="400">
        <Text size="L400">{`Restoring: ${Math.round((done / total) * 100)}%`}</Text>
      </Badge>
      <Box grow="Yes" direction="Column">
        <ProgressBar variant="Secondary" size="300" value={done} max={total} />
      </Box>
      <Badge variant="Secondary" fill="Soft" size="400" radii="Pill">
        <Text size="L400">{`${done} / ${total}`}</Text>
      </Badge>
    </Box>
  );
}
