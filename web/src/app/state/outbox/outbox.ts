import { Atom, atom, createStore } from 'jotai';
import { atomFamily } from 'jotai-family';
import type { Descendant } from 'slate';

import { IReplyDraft, TUploadCaption, TUploadItem } from '../room/roomInputDrafts';
import { MsgContent, outboxSendCount } from './sends';
// Type-only: the worker client is a live object owned by the composer, never
// part of the entry data (see the registry at the bottom of this file).
import type { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';

type JotaiStore = ReturnType<typeof createStore>;

/**
 * Lifecycle of a message between "the user pressed send" and "the backend's
 * send queue holds every event of it":
 *
 * - `preparing`: the page is reading the files for their details (sizes,
 *   blurhash, thumbnails) and handing them to the backend, one by one. Each
 *   file shows in the timeline, with its upload's progress, from the moment
 *   the backend has it. A file this device cannot keep until it is uploaded
 *   is uploaded first, on the card, and handed over once it is up.
 * - `failed`: preparing or handing over a file failed; terminal until the
 *   user retries, which picks up at the first event the backend does not
 *   have yet.
 * - `withdrawn`: the user took back what the backend does not have yet while
 *   its draft held something newer. It is not sent and holds nothing up; it
 *   waits until the user puts it back in the message box or deletes it.
 *
 * An entry holds its room's place in the send order from the moment it is
 * submitted: a text message sent while an entry of its room is on the card
 * becomes an entry of its own behind it, so nothing overtakes what was sent
 * first, also not a failed entry, until it is retried or removed.
 *
 * Uploading, encrypting and sending are the send queue's: they survive the
 * page, and the timeline shows and cancels them. Until then the entry is
 * written down on this device (see `journal.ts`) and taken up again at the
 * next start.
 */
export type OutboxEntryStatus = 'preparing' | 'failed' | 'withdrawn';

/** Whether a restart finds the entry: being written, written, or not. */
export type OutboxJournalState = 'pending' | 'written' | 'unwritten';

/** Why an entry failed, as far as the card tells it apart. */
export type OutboxFailure = 'tooLarge' | 'other';

/** A file being uploaded from the card, as this device cannot keep it. */
export type OutboxDirectUpload = {
  /** The file's index in `items`. */
  index: number;
  loaded: number;
  total: number;
};

/** A message without files: its content, the event it replies to, its type. */
export type OutboxText = {
  content: MsgContent;
  replyTo?: string;
  /** `m.room.message` when absent. */
  eventType?: string;
};

export type MediaOutboxEntry = {
  id: string;
  kind: 'media' | 'text';
  roomId: string;
  threadId?: string;
  /** The timeline variant when the submission was made. */
  showHidden?: boolean;
  /** Composer view at submit time. Null means the room's main timeline. */
  draftThreadId?: string | null;
  createdAt: number;
  /** Show the tray card immediately when this entry is recovered from the journal. */
  restored?: true;
  status: OutboxEntryStatus;
  error?: string;
  failure?: OutboxFailure;
  /** How many of the entry's events the backend already has, in order. */
  issued: number;
  /** The transaction ID each event is queued under, in send order. */
  txnIds: string[];
  journal: OutboxJournalState;
  direct?: OutboxDirectUpload;
  /**
   * When a direct upload cut off on the way is tried again, while it waits
   * to (epoch milliseconds).
   */
  retryAt?: number;
  /**
   * Waits behind a message to the same room that another tab of this
   * device is still handing over (see `otherTabsSubmissions`).
   */
  heldElsewhere?: boolean;
  /**
   * Composer text at submit time: a caption on a single file, or its own text
   * event after two or more files (see `buildOutboxSendContents`). On a text
   * entry, what the card shows.
   */
  caption?: TUploadCaption;
  /** Editor fragment as composed, for undo. */
  draftFragment?: Descendant[];
  /** Reply draft snapshot; the relation rides the event carrying the text (else the first file). */
  replyTo?: IReplyDraft;
  /** Frozen copy of the staged upload items; none on a text entry. */
  items: TUploadItem[];
  /** A text entry's message, as it is sent, and the event it replies to. */
  text?: OutboxText;
  /** In-memory notification for the composer that submitted this entry. */
  onAccepted?: () => void;
};

export type OutboxEntry = MediaOutboxEntry;

export type OutboxAction =
  | { type: 'ADD'; entry: OutboxEntry }
  /**
   * Entries taken up again (at a start, or from a tab that was closed) take
   * their place by when they were submitted.
   */
  | { type: 'RESTORE'; entries: OutboxEntry[] }
  | { type: 'PATCH'; id: string; patch: Partial<Omit<MediaOutboxEntry, 'id' | 'kind'>> }
  | { type: 'REMOVE'; id: string }
  | { type: 'CLEAR' };

const baseOutboxAtom = atom<OutboxEntry[]>([]);

export const outboxAtom = atom<OutboxEntry[], [OutboxAction], undefined>(
  (get) => get(baseOutboxAtom),
  (get, set, action) => {
    const entries = get(baseOutboxAtom);
    if (action.type === 'ADD') {
      set(baseOutboxAtom, [...entries, action.entry]);
      return;
    }
    if (action.type === 'RESTORE') {
      const known = new Set(entries.map((entry) => entry.id));
      const fresh = action.entries.filter((entry) => !known.has(entry.id));
      // Stable: entries submitted at the same moment keep their order.
      if (fresh.length > 0) {
        set(
          baseOutboxAtom,
          [...fresh, ...entries].sort((a, b) => a.createdAt - b.createdAt)
        );
      }
      return;
    }
    if (action.type === 'PATCH') {
      set(
        baseOutboxAtom,
        entries.map((entry) => (entry.id === action.id ? { ...entry, ...action.patch } : entry))
      );
      return;
    }
    if (action.type === 'REMOVE') {
      set(
        baseOutboxAtom,
        entries.filter((entry) => entry.id !== action.id)
      );
      return;
    }
    if (entries.length > 0) set(baseOutboxAtom, []);
  }
);

/** Submission order is array order, which is also the tray's render order. */
export const roomOutboxAtomFamily = atomFamily<string, Atom<OutboxEntry[]>>((roomId) =>
  atom((get) => get(baseOutboxAtom).filter((entry) => entry.roomId === roomId))
);

export type OutboxEntryInput = Pick<
  MediaOutboxEntry,
  | 'roomId'
  | 'threadId'
  | 'showHidden'
  | 'draftThreadId'
  | 'caption'
  | 'draftFragment'
  | 'replyTo'
  | 'items'
>;

const newTxnId = () => window.crypto.randomUUID().replace(/-/g, '');

export const createOutboxEntry = (input: OutboxEntryInput): MediaOutboxEntry => ({
  ...input,
  kind: 'media',
  id: window.crypto.randomUUID(),
  createdAt: Date.now(),
  status: 'preparing',
  issued: 0,
  txnIds: Array.from({ length: outboxSendCount(input) }, newTxnId),
  journal: 'pending',
});

/** A text or sticker submission to the room send queue. */
export const createTextOutboxEntry = (
  input: {
    roomId: string;
    threadId?: string;
    showHidden?: boolean;
    draftThreadId?: string | null;
    replyDraft?: IReplyDraft;
    draftFragment?: Descendant[];
    onAccepted?: () => void;
  } & OutboxText
): MediaOutboxEntry => ({
  kind: 'text',
  id: window.crypto.randomUUID(),
  roomId: input.roomId,
  threadId: input.threadId,
  showHidden: input.showHidden,
  draftThreadId: input.draftThreadId,
  replyTo: input.replyDraft,
  draftFragment: input.draftFragment,
  onAccepted: input.onAccepted,
  createdAt: Date.now(),
  status: 'preparing',
  issued: 0,
  txnIds: [newTxnId()],
  journal: 'pending',
  caption: { body: typeof input.content.body === 'string' ? input.content.body : '' },
  items: [],
  text: { content: input.content, replyTo: input.replyTo, eventType: input.eventType },
});

/**
 * Drops the entry: the user withdrew what the backend does not have yet.
 * Events it already has are in the timeline, which cancels them; the
 * manager stops what it was doing with the entry, and calls back an event
 * that it was handing over at that moment.
 */
export const cancelOutboxEntry = (store: JotaiStore, entry: OutboxEntry): void => {
  store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
};

/** Withdraws the entry as `cancelOutboxEntry` does, and keeps what it says for the user. */
export const withdrawOutboxEntry = (store: JotaiStore, entry: OutboxEntry): void => {
  store.set(outboxAtom, {
    type: 'PATCH',
    id: entry.id,
    patch: { status: 'withdrawn', error: undefined, failure: undefined, retryAt: undefined },
  });
};

/** Whether the entry is still to be sent, and what comes after it waits. */
export const isToBeSent = (entry: OutboxEntry): boolean => entry.status !== 'withdrawn';

/** Prepares a failed entry again, from the first event the backend lacks. */
export const resumeOutboxEntry = (store: JotaiStore, entry: MediaOutboxEntry): void => {
  store.set(outboxAtom, {
    type: 'PATCH',
    id: entry.id,
    patch: { status: 'preparing', error: undefined, failure: undefined },
  });
};

// The animated-thumbnail worker client lives in the composer (one per mounted
// RoomInput) and can't be serialized, so it is handed to the manager through
// this registry instead of riding on the entry. A missing client is not fatal:
// the entry's item snapshot already carries any prep result that had completed
// by submit time, and the builders fall back to a static thumbnail.
const entryThumbnailClients = new Map<string, AnimatedThumbnailWorkerClient>();

export const registerOutboxThumbnailClient = (
  entryId: string,
  client?: AnimatedThumbnailWorkerClient
): void => {
  if (client) entryThumbnailClients.set(entryId, client);
};

export const getOutboxThumbnailClient = (
  entryId: string
): AnimatedThumbnailWorkerClient | undefined => entryThumbnailClients.get(entryId);

export const dropOutboxThumbnailClient = (entryId: string): void => {
  entryThumbnailClients.delete(entryId);
};
