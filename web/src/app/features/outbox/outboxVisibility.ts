import type { OutboxEntry } from '../../state/outbox';

/** Milliseconds until the tray should show this entry, or zero to show it now. */
export const outboxEntryVisibilityDelay = (
  entry: Pick<OutboxEntry, 'kind' | 'status' | 'createdAt' | 'restored' | 'retryAt'>,
  now: number
): number => {
  if (entry.status !== 'preparing' || entry.restored || entry.retryAt !== undefined) return 0;
  const delay = entry.kind === 'media' ? 1_000 : 2_000;
  return Math.max(0, entry.createdAt + delay - now);
};
