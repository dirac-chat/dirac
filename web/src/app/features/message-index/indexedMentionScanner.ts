/* eslint-disable no-await-in-loop, no-restricted-syntax */
import type { MentionBatch, MentionCursor } from './types';

export type MentionPointer = { eventId: string; originServerTs: number };
export type IndexedMentionProgress = {
  version?: string;
  mentions: MentionPointer[];
  scanned: number;
  oldestTs?: number;
  head?: MentionCursor;
  tail?: MentionCursor;
  hasOlder: boolean;
  refreshing: boolean;
  refreshCursor?: MentionCursor;
  pendingHead?: MentionCursor;
  refreshScanned: number;
};
export const emptyIndexedMentionProgress = (): IndexedMentionProgress => ({
  mentions: [],
  scanned: 0,
  hasOlder: true,
  refreshing: false,
  refreshScanned: 0,
});

export function reopenIndexedMentions(cached: IndexedMentionProgress): IndexedMentionProgress {
  const { head } = cached;
  return {
    ...cached,
    refreshing: !!head,
    refreshCursor: undefined,
    pendingHead: undefined,
    scanned: cached.scanned - cached.refreshScanned,
    refreshScanned: 0,
    mentions:
      cached.refreshing && head
        ? cached.mentions.filter(
            (row) =>
              row.originServerTs < head.ts ||
              (row.originServerTs === head.ts && row.eventId <= head.eventId)
          )
        : cached.mentions,
  };
}

// Content never enters the cache: only matching pointers and paging bookkeeping.
// The hook scopes entries to account, room and names, and revalidates on reopen.
export async function advanceIndexedMentions(
  previous: IndexedMentionProgress,
  read: (
    cursor?: MentionCursor,
    newerThan?: MentionCursor,
    version?: string,
    scannedFrom?: MentionCursor
  ) => Promise<MentionBatch>,
  matches: (content: Record<string, unknown>) => boolean,
  userId: string,
  active: () => boolean
): Promise<IndexedMentionProgress | undefined> {
  const batch = await read(
    previous.refreshing ? previous.refreshCursor : previous.tail,
    previous.refreshing ? previous.head : undefined,
    previous.version,
    previous.tail
  );
  if (!active()) return undefined;
  const state = batch.reset ? emptyIndexedMentionProgress() : { ...previous };
  const mentions = [...state.mentions];
  let started = performance.now();
  for (const row of batch.rows) {
    if (row.sender !== userId && matches(JSON.parse(row.content))) {
      mentions.push({ eventId: row.eventId, originServerTs: row.originServerTs });
    }
    if (performance.now() - started >= 8) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      if (!active()) return undefined;
      started = performance.now();
    }
  }
  state.version = batch.version;
  state.mentions = [...new Map(mentions.map((item) => [item.eventId, item])).values()].sort(
    (a, b) => b.originServerTs - a.originServerTs || (a.eventId < b.eventId ? 1 : -1)
  );
  state.scanned += batch.rows.length;
  const newest = batch.rows[0];
  if (state.refreshing) {
    state.hasOlder = batch.hasOlder ?? state.hasOlder;
    state.refreshScanned += batch.rows.length;
    state.pendingHead ??= newest && { ts: newest.originServerTs, eventId: newest.eventId };
    state.refreshCursor = batch.cursor ?? state.refreshCursor;
    if (!batch.hasMore) {
      state.head = state.pendingHead ?? state.head;
      state.refreshing = false;
      state.refreshScanned = 0;
      state.pendingHead = undefined;
      state.refreshCursor = undefined;
    }
  } else {
    state.head ??= newest && { ts: newest.originServerTs, eventId: newest.eventId };
    state.tail = batch.cursor ?? state.tail;
    state.oldestTs = batch.cursor?.ts ?? state.oldestTs;
    state.hasOlder = batch.hasMore;
  }
  return state;
}
