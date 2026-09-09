import {
  EventType,
  MatrixEvent,
  Room,
  Thread,
  inMainTimelineForReceipt,
  threadIdForReceipt,
} from 'matrix-js-sdk';
import { ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';

/** Batch the SDK's read decisions without duplicating its receipt implementation.
 * Within one timeline/receipt context, read coverage is a prefix by timeline
 * order or by timestamp. On a chain increasing in both, it is therefore a prefix.
 * Splitting into such chains also handles federated messages arriving out of ts order.
 */
export const createTimelineUnreadLookup = (
  room: Room,
  userId: string,
  eligible: (event: MatrixEvent) => boolean,
  isUnread: (event: MatrixEvent) => boolean
): ((event: MatrixEvent) => boolean) => {
  const decisions = new WeakMap<MatrixEvent, boolean>();
  const contexts: (Room | Thread)[] = [room, ...room.getThreads()];
  const noReceipts =
    !room.accountData.get(EventType.FullyRead) &&
    contexts.every(
      (context) =>
        typeof context.getReadReceiptForUserId === 'function' &&
        !context.getReadReceiptForUserId(userId, false, ReceiptType.Read) &&
        !context.getReadReceiptForUserId(userId, false, ReceiptType.ReadPrivate)
    ) &&
    !room.getLastUnthreadedReceiptFor(userId);
  const collect = (context: Room | Thread, main: boolean) => {
    const timeline = main ? room.getLiveTimeline() : (context as Thread).liveTimeline;
    const events = timeline.getEvents();
    const timelineSet = main ? room.getUnfilteredTimelineSet() : (context as Thread).timelineSet;
    // Test doubles or events outside an SDK timeline use the original predicate.
    if (!timelineSet?.getTimelineForEvent) return;
    const positions = new Map<string, number>();
    const candidates: { event: MatrixEvent; index: number }[] = [];
    events.forEach((event, index) => {
      const id = event.getId();
      if (
        !id ||
        timelineSet.getTimelineForEvent(id) !== timeline ||
        (main
          ? !inMainTimelineForReceipt(event)
          : inMainTimelineForReceipt(event) || threadIdForReceipt(event) !== (context as Thread).id)
      )
        return;
      positions.set(id, index);
      if (eligible(event) && !event.isRedacted() && event.getRelation()?.rel_type !== 'm.replace')
        candidates.push({ event, index });
    });
    let readThrough = -1;
    if (noReceipts && candidates.length) {
      // Without receipts, the SDK's only remaining rule is whether this user
      // sent the latest event in this receipt context. It is uniform per context.
      const unread = isUnread(candidates[0].event);
      candidates.forEach(({ event }) => decisions.set(event, unread));
      return;
    }
    [ReceiptType.Read, ReceiptType.ReadPrivate].forEach((type) => {
      const receipt = context.getReadReceiptForUserId(userId, false, type);
      const index = receipt ? positions.get(receipt.eventId) : undefined;
      const scope = main ? 'main' : (context as Thread).id;
      if (
        receipt &&
        index !== undefined &&
        (!receipt.data.thread_id || receipt.data.thread_id === scope) &&
        room.hasUserReadEvent(userId, receipt.eventId)
      )
        readThrough = Math.max(readThrough, index);
    });
    if (main) {
      const fullyRead = room.accountData.get(EventType.FullyRead)?.getContent().event_id;
      readThrough = Math.max(readThrough, positions.get(fullyRead) ?? -1);
    }
    const chains: MatrixEvent[][] = [];
    // Tails are descending. Updating the first tail <= ts preserves that order.
    candidates.forEach(({ event, index }) => {
      if (index <= readThrough) {
        decisions.set(event, false);
        return;
      }
      let low = 0;
      let high = chains.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const chain = chains[mid];
        if (chain[chain.length - 1].getTs() <= event.getTs()) high = mid;
        else low = mid + 1;
      }
      if (low === chains.length) chains.push([]);
      chains[low].push(event);
    });
    chains.forEach((chain) => {
      let low = 0;
      let high = chain.length;
      if (isUnread(chain[0])) high = 0;
      else if (!isUnread(chain[chain.length - 1])) low = high;
      else {
        while (low < high) {
          const mid = Math.floor((low + high) / 2);
          if (isUnread(chain[mid])) high = mid;
          else low = mid + 1;
        }
      }
      chain.forEach((event, index) => decisions.set(event, index >= low));
    });
  };
  collect(room, true);
  room.getThreads().forEach((thread) => collect(thread, false));
  return (event) => decisions.get(event) ?? isUnread(event);
};
