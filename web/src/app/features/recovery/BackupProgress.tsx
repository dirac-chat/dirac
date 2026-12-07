import React from 'react';
import { Badge, Box, percent, ProgressBar, Spinner, Text } from 'folds';
import { RestoreProgress } from '../../../backend/protocol.gen';

// Fetching the keys from the homeserver and decrypting them takes most of a
// restore, and nothing can be counted until it is done: it is said as such,
// not as a restore stuck at 0%.
function BackupProgressFetching() {
  return (
    <Box grow="Yes" gap="200" alignItems="Center" data-testid="backup-restore-progress">
      <Spinner size="50" variant="Secondary" fill="Soft" />
      <Text size="T200">Fetching the keys from the backup…</Text>
    </Box>
  );
}

export function BackupProgress({ total, done }: RestoreProgress) {
  // The keys are still being fetched.
  if (total === 0) return <BackupProgressFetching />;
  return (
    <Box grow="Yes" gap="200" alignItems="Center" data-testid="backup-restore-progress">
      <Badge variant="Secondary" fill="Solid" radii="300">
        <Text size="L400">
          Restoring: {`${Math.round(total > 0 ? percent(0, total, done) : 0)}%`}
        </Text>
      </Badge>
      <Box grow="Yes" direction="Column">
        <ProgressBar variant="Secondary" size="300" min={0} max={Math.max(total, 1)} value={done} />
      </Box>
      <Badge variant="Secondary" fill="Soft" radii="Pill">
        <Text size="L400">
          {done} / {total}
        </Text>
      </Badge>
    </Box>
  );
}
