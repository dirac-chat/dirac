import type { RestoredBackup } from '../../../../backend/protocol.gen';

const keys = (count: number): string => `${count} ${count === 1 ? 'key' : 'keys'}`;

/**
 * What a restore from the key backup brought, in words: the keys it restored
 * count only those it could read, and those it could not are told apart.
 */
export function restoreReport({ total, imported, skipped, failed }: RestoredBackup): {
  restored: string;
  failed?: string;
} {
  const read = imported + skipped;
  return {
    restored: `Restored ${keys(
      read
    )} of the ${total} in the backup: ${imported} new, ${skipped} already on this device.`,
    failed: failed > 0 ? `${keys(failed)} could not be read.` : undefined,
  };
}
