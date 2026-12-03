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

/**
 * `backupTurnedOff`, or `undefined` while a setting that could decide is
 * still being read: `undefined` stands for one not read yet, `null` for one
 * the account does not have. Nothing is said about the backup until then.
 */
export const backupChoice = (keyBackup: unknown, unstable: unknown): boolean | undefined => {
  const enabled = (keyBackup as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled === 'boolean') return !enabled;
  if (keyBackup === undefined || unstable === undefined) return undefined;
  return backupTurnedOff(keyBackup, unstable);
};
