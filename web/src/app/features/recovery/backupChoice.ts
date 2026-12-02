/** The account data events that hold the user's choice about the key backup. */
export const KEY_BACKUP_EVENT = 'm.key_backup';
/** MSC4287's unstable form, still written by older clients (opposite sense). */
export const BACKUP_DISABLED_EVENT = 'm.org.matrix.custom.backup_disabled';

/**
 * Whether the user turned the key backup off, in this or another client, from
 * the contents of `m.key_backup` (Matrix 1.19) and of its unstable form. An
 * explicit `enabled` decides; anything else means no choice was made.
 */
export const backupTurnedOff = (keyBackup: unknown, unstable: unknown): boolean => {
  const enabled = (keyBackup as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled === 'boolean') return !enabled;
  return (unstable as { disabled?: unknown } | null | undefined)?.disabled === true;
};
