import { EventItem, TimelineItem } from '../../../backend/protocol.gen';

/**
 * Who has seen an event: everyone whose read receipt is on it or on a later
 * event of the timeline, the latest readers first. The timeline places each
 * user's receipt only on the newest event they have read, so the event's own
 * receipts alone would leave out everyone who has read further.
 */
export const readersOf = (items: ReadonlyArray<TimelineItem>, item: EventItem): string[] => {
  const index = items.findIndex((entry) => entry.kind === 'event' && entry.id === item.id);
  // An event the timeline no longer holds: what it carried when it was shown.
  const from: ReadonlyArray<TimelineItem> =
    index < 0 ? [{ kind: 'event', ...item }] : items.slice(index);
  const readers = new Set<string>();
  for (let cursor = from.length - 1; cursor >= 0; cursor -= 1) {
    const entry = from[cursor];
    if (entry.kind === 'event') entry.receipts.forEach((receipt) => readers.add(receipt.userId));
  }
  return Array.from(readers);
};
