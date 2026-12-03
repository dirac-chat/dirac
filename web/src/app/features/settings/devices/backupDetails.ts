import type { BackupInfo } from '../../../../backend/protocol.gen';

/**
 * What the backup menu says of the homeserver's backup: its version and key
 * count only once they were read for this opening, never those of an earlier
 * read while a new one is under way or after it failed.
 */
export function backupDetails(
  info: BackupInfo | undefined,
  checked: boolean,
  error: string | undefined
): string[] {
  if (error !== undefined) return [`Could not read the backup: ${error}`];
  if (!checked || !info) return ['Reading the backup from the server…'];
  return [`Version: ${info.version ?? 'NIL'}`, `Keys: ${info.count ?? 'NIL'}`];
}
