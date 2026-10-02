/* eslint-disable no-console */
import { EventTimeline, EventType, IContent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { RoomMessageEventContent, StickerEventContent } from 'matrix-js-sdk/lib/@types/events';

import {
  MediaOutboxRecord,
  OutboxRecord,
  PersistedOutboxItem,
  TextOutboxRecord,
  deleteOutboxRecord,
  deleteUserOutboxRecords,
  getOutboxRecords,
  mediaRecordId,
  putOutboxRecord,
  textRecordId,
} from './outboxDB';
// Type-only: the journal must not depend on the atoms at runtime, or the two
// modules would import each other in a cycle.
import type { MediaOutboxEntry, OutboxEntry, TextOutboxEntry } from './outbox';
import { TUploadItem } from '../room/roomInputDrafts';
import { TUploadContent } from '../../utils/matrix';

// The journal is best-effort: a failed IndexedDB write costs crash recovery,
// never the send itself, so every call site is fire-and-forget.
const journalError = (error: unknown) => {
  console.warn('[Outbox] Persistence write failed:', error);
};

const contentName = (file: TUploadContent, fallback: string): string =>
  'name' in file ? file.name : fallback;

/**
 * Ceiling on what one media entry may put in the journal. Above it the entry is
 * not journaled at all: writing hundreds of megabytes of blob into IndexedDB on
 * the submit path risks the origin's quota (and the eviction/abort cliff behind
 * it) for every *other* record too, so refresh persistence is deliberately
 * traded away for the outliers. The send itself is untouched — it runs from the
 * in-memory entry either way.
 */
const MAX_JOURNAL_BYTES = 64 * 1024 * 1024;

// Once per session: the cap is a property of the entry, so a user sending big
// files would otherwise get the same warning on every submit.
let warnedOversizeJournal = false;

export const persistMediaEntry = (mx: MatrixClient, entry: MediaOutboxEntry): void => {
  const userId = mx.getUserId();
  if (!userId) return;

  const totalBytes = entry.items.reduce((sum, item) => sum + item.originalFile.size, 0);
  if (totalBytes > MAX_JOURNAL_BYTES) {
    if (!warnedOversizeJournal) {
      warnedOversizeJournal = true;
      console.warn(
        `[Outbox] Entry is too large to journal (${totalBytes} bytes > ${MAX_JOURNAL_BYTES}); ` +
          'it will not survive a restart.'
      );
    }
    return;
  }

  const items: PersistedOutboxItem[] = entry.items.map((item) => ({
    id: item.id,
    // The *plaintext* original. Encrypted variants are built at staging time
    // against a key state that may have rotated by the time we restore, and the
    // upload has to restart from zero anyway.
    blob: item.originalFile,
    name: contentName(item.originalFile, 'attachment'),
    mimeType: item.originalFile.type,
    metadata: item.metadata,
  }));

  const record: MediaOutboxRecord = {
    id: mediaRecordId(userId, entry.id),
    kind: 'media',
    userId,
    entryId: entry.id,
    roomId: entry.roomId,
    threadId: entry.threadId,
    createdAt: entry.createdAt,
    caption: entry.caption,
    replyTo: entry.replyTo,
    items,
  };
  putOutboxRecord(record).catch(journalError);
};

export type TextSendInput = {
  txnId: string;
  roomId: string;
  threadId?: string;
  /** Omitted for `m.room.message`; set by the sticker path. */
  eventType?: string;
  content: IContent;
  /** Set by the media pipeline's hand-off; see `TextOutboxRecord`. */
  sourceEntryId?: string;
};

/**
 * Journal a send at the moment it is issued. `content` is a complete built
 * event content, so recovery is a plain re-send — which is also why the media
 * pipeline hands its entries over to this shape once it reaches `sendMessage`.
 */
export const persistTextSend = (mx: MatrixClient, input: TextSendInput): void => {
  const userId = mx.getUserId();
  if (!userId) return;

  const record: TextOutboxRecord = {
    id: textRecordId(userId, input.txnId),
    kind: 'text',
    userId,
    txnId: input.txnId,
    roomId: input.roomId,
    threadId: input.threadId,
    eventType: input.eventType,
    content: input.content,
    createdAt: Date.now(),
    sourceEntryId: input.sourceEntryId,
  };
  putOutboxRecord(record).catch(journalError);
};

/** The event was confirmed (or explicitly discarded): the record's job is done. */
export const forgetTextSend = (mx: MatrixClient, txnId: string): void => {
  const userId = mx.getUserId();
  if (!userId) return;
  deleteOutboxRecord(textRecordId(userId, txnId)).catch(journalError);
};

export const forgetMediaEntry = (mx: MatrixClient, entryId: string): void => {
  const userId = mx.getUserId();
  if (!userId) return;
  deleteOutboxRecord(mediaRecordId(userId, entryId)).catch(journalError);
};

export const forgetOutboxEntry = (mx: MatrixClient, entry: OutboxEntry): void => {
  if (entry.kind === 'text') {
    forgetTextSend(mx, entry.txnId);
    return;
  }
  forgetMediaEntry(mx, entry.id);
};

/**
 * Logout purge (see docs/sending.md, Logout). Media records hold plaintext
 * originals of files bound for encrypted rooms, so they must not outlive the
 * session — but a failure here must not block the logout either.
 */
export const purgeOutbox = (mx: MatrixClient): Promise<void> => {
  const userId = mx.getUserId();
  if (!userId) return Promise.resolve();
  return deleteUserOutboxRecords(userId).catch(journalError);
};

/**
 * Re-send a restored entry with its **original** transaction id. The homeserver
 * dedupes by (device, txnId), so if the first attempt actually reached it
 * before we went away, this resolves to the same event instead of posting a
 * duplicate — which is what makes an unattended retry safe at all.
 */
export const resendTextEntry = (mx: MatrixClient, entry: TextOutboxEntry): Promise<unknown> => {
  const { roomId, threadId, txnId, content } = entry;
  if (entry.eventType === EventType.Sticker) {
    return mx.sendEvent(
      roomId,
      threadId ?? null,
      EventType.Sticker,
      content as StickerEventContent,
      txnId
    );
  }
  if (threadId) {
    return mx.sendMessage(roomId, threadId, content as RoomMessageEventContent, txnId);
  }
  return mx.sendMessage(roomId, content as RoomMessageEventContent, txnId);
};

// How far back to look for the event a record may already have produced,
// counted across every *loaded* timeline of the room rather than within one.
// Recent history is all that can matter — the record was written moments before
// the session ended — but "recent" is not the same as "the live timeline": a
// sync-loaded live timeline commonly holds only a few dozen events, and a
// limited sync starts a fresh one, so the scan follows the backwards links.
const RECONCILE_SCAN_LIMIT = 300;

const matchesTxnId = (mEvent: MatrixEvent, txnId: string): boolean =>
  mEvent.getUnsigned().transaction_id === txnId || mEvent.getTxnId() === txnId;

/**
 * Walk newest-to-oldest from `start` through its linked (already loaded)
 * neighbors, stopping after `RECONCILE_SCAN_LIMIT` events in total. Nothing is
 * paginated in: the answer has to be cheap and synchronous, and an event old
 * enough to have fallen out of memory is old enough not to be ours.
 */
const scanTimelinesForTxn = (start: EventTimeline | null, txnId: string): boolean => {
  const visited = new Set<EventTimeline>();
  let timeline = start;
  let budget = RECONCILE_SCAN_LIMIT;

  while (timeline && budget > 0 && !visited.has(timeline)) {
    visited.add(timeline);
    const events = timeline.getEvents();
    for (let i = events.length - 1; i >= 0 && budget > 0; i -= 1) {
      budget -= 1;
      if (matchesTxnId(events[i], txnId)) return true;
    }
    timeline = timeline.getNeighbouringTimeline(EventTimeline.BACKWARDS);
  }
  return false;
};

/**
 * Did this send actually land? The SDK's own pending-event persistence is inert
 * under `Chronological` ordering, so an unconfirmed record means either the
 * send never completed *or* the confirmation arrived while we were closed —
 * only the room's own timeline can tell the two apart (see docs/sending.md,
 * Restore after restart).
 */
const isTxnConfirmed = (room: Room, record: TextOutboxRecord): boolean => {
  if (scanTimelinesForTxn(room.getLiveTimeline(), record.txnId)) return true;
  if (record.threadId) {
    const thread = room.getThread(record.threadId);
    if (thread && scanTimelinesForTxn(thread.liveTimeline, record.txnId)) return true;
  }
  return false;
};

const restoreItem = (item: PersistedOutboxItem): TUploadItem => {
  // `originalFile` is the plaintext blob of whichever variant was staged at
  // submit time (geo-stripped, HEIC already converted, compressed if that was
  // the active choice), so the *content* survives intact. What is deliberately
  // not journaled is the surrounding staging state: the compression record (so
  // a restored item can no longer be toggled back to the other variant) and any
  // animated-thumbnail prep (the builders regenerate it, or fall back to a
  // static thumbnail). `encInfo: undefined` is what makes the manager's
  // `ensureEncrypted` re-encrypt against the room's current key state.
  // The stored name is the real file name and has to survive: it is the event's
  // `filename`/`body`, so degrading it would rename the user's attachment. The
  // fallback only covers a record whose source was a nameless Blob.
  const file = new File([item.blob], item.name || 'attachment', { type: item.mimeType });
  return {
    id: item.id,
    file,
    originalFile: file,
    metadata: item.metadata,
    encInfo: undefined,
    animatedThumbnail: { status: 'idle', attempted: false },
  };
};

const restoreEntry = (record: OutboxRecord): OutboxEntry => {
  if (record.kind === 'text') {
    const entry: TextOutboxEntry = {
      kind: 'text',
      // The record id is derived from the txn id, so entry id ↔ record id stays
      // a pure function in both directions.
      id: record.id,
      roomId: record.roomId,
      threadId: record.threadId,
      createdAt: record.createdAt,
      status: 'failed',
      txnId: record.txnId,
      eventType: record.eventType,
      content: record.content,
    };
    return entry;
  }
  const entry: MediaOutboxEntry = {
    kind: 'media',
    id: record.entryId,
    roomId: record.roomId,
    threadId: record.threadId,
    createdAt: record.createdAt,
    // Paused, never auto-resumed (see docs/sending.md, Restore after restart):
    // the user's send intent is old enough that a silent send would be a
    // surprise.
    status: 'interrupted',
    caption: record.caption,
    replyTo: record.replyTo,
    items: record.items.map(restoreItem),
  };
  return entry;
};

/**
 * How long an unconfirmed record may sit in the journal before it is dropped
 * unread — the same bound, for the same reason, as the share target's
 * stale-share expiry. A send intent a week old is not going to be honored, and
 * a media record holds the *plaintext* original of a file bound for an
 * encrypted room: an unrestorable record (a room that never loads again, say)
 * must not become an immortal one.
 */
const RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Startup restore: read this user's journal, reconcile it against what the
 * rooms already contain, and turn what survives into tray entries.
 *
 * `isSettled` is the live confirmation set the listeners fill while this read is
 * in flight — an echo can land in the milliseconds an IndexedDB read takes, and
 * without it that record would be restored as a "failed" message the user has
 * actually already sent.
 */
// `makeTxnId` is "m<ms>.<counter>", so a lexical compare puts ".10" before
// ".9" and the restored tray would show the events of one send out of order.
const txnOrder = (txnId: string): [number, number] => {
  const match = /^m(\d+)\.(\d+)$/.exec(txnId);
  return match ? [Number(match[1]), Number(match[2])] : [0, 0];
};

// Oldest first. Every text record of one `issueSends` loop shares a
// `createdAt` millisecond, so ties fall back to the txn id, parsed numerically.
// A media record only ties with text records in theory (it is written at
// submit, they at send); it sorts before them so the comparator stays total.
const compareOutboxRecords = (a: OutboxRecord, b: OutboxRecord): number => {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.kind !== 'text' || b.kind !== 'text') {
    if (a.kind === b.kind) return 0;
    return a.kind === 'media' ? -1 : 1;
  }
  const [aTs, aCounter] = txnOrder(a.txnId);
  const [bTs, bCounter] = txnOrder(b.txnId);
  return aTs - bTs || aCounter - bCounter;
};

export const restoreOutboxEntries = async (
  mx: MatrixClient,
  isSettled?: (txnId: string) => boolean
): Promise<OutboxEntry[]> => {
  const userId = mx.getUserId();
  if (!userId) return [];

  const stored = await getOutboxRecords(userId);

  const expiredBefore = Date.now() - RECORD_MAX_AGE_MS;
  const records = stored.filter((record) => {
    if (record.createdAt >= expiredBefore) return true;
    deleteOutboxRecord(record.id).catch(journalError);
    return false;
  });

  // A media record whose hand-off text records are still here has already had
  // its sends issued (`OutboxManager.issueSends` journals them all *before* it
  // calls `sendMessage`), so restoring it would re-upload and re-post the whole
  // entry. Those text records carry the fully built content, mxc URLs and all:
  // they are the recovery path, and the media record is stale by construction.
  const issuedEntryIds = new Set<string>();
  records.forEach((record) => {
    if (record.kind === 'text' && record.sourceEntryId) issuedEntryIds.add(record.sourceEntryId);
  });

  const entries: OutboxEntry[] = [];

  records
    .slice()
    .sort(compareOutboxRecords)
    .forEach((record) => {
      if (record.kind === 'media' && issuedEntryIds.has(record.entryId)) {
        deleteOutboxRecord(record.id).catch(journalError);
        return;
      }
      // Confirmed by a live listener while the read above was in flight. Media
      // records have no txn id and cannot be settled this way — the
      // `sourceEntryId` check above is their equivalent.
      if (record.kind === 'text' && isSettled?.(record.txnId)) {
        deleteOutboxRecord(record.id).catch(journalError);
        return;
      }
      const room = mx.getRoom(record.roomId);
      // Not loaded (yet): a `fromCache` PREPARED sync, or a room whose state has
      // not come down this sync. That is not evidence the send is dead, so the
      // record is skipped, never deleted — it gets another chance next launch,
      // and the age cap above is what stops a truly orphaned one living forever.
      if (!room) return;
      if (record.kind === 'text' && isTxnConfirmed(room, record)) {
        deleteOutboxRecord(record.id).catch(journalError);
        return;
      }
      entries.push(restoreEntry(record));
    });

  return entries;
};
