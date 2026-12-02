import { Focus, TimelineItem } from '../../../backend/protocol.gen';

/**
 * What changes when someone reads further: the events of a timeline and the
 * receipts on them. The account's own receipt is not among them.
 */
export const receiptKey = (items: ReadonlyArray<TimelineItem>): string =>
  items
    .map((item) =>
      item.kind === 'event'
        ? `${item.eventId ?? item.id}:${item.receipts.map((receipt) => receipt.userId).join(',')}`
        : ''
    )
    .join('|');

/** The timeline whose readers count: a thread's own, or the room's live one. */
export const readersFocus = (focus: Focus): Focus => (focus.t === 'thread' ? focus : { t: 'live' });
