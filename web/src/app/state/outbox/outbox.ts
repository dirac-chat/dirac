import { Atom, atom, createStore } from 'jotai';
import { atomFamily } from 'jotai-family';

import { IReplyDraft, TUploadCaption, TUploadItem } from '../room/roomInputDrafts';
// Type-only: the worker client is a live object owned by the composer, never
// part of the entry data (see the registry at the bottom of this file).
import type { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';

type JotaiStore = ReturnType<typeof createStore>;

/**
 * Lifecycle of an attachment-bearing message between "the user pressed send"
 * and "the backend's send queue holds every event of it":
 *
 * - `preparing`: the page is reading the files for their details (sizes,
 *   blurhash, thumbnails) and handing them to the backend, one by one. Each
 *   file shows in the timeline, with its upload's progress, from the moment
 *   the backend has it.
 * - `failed`: preparing or handing over a file failed; terminal until the
 *   user retries, which picks up at the first file the backend does not
 *   have yet.
 *
 * Uploading, encrypting and sending are the send queue's: they survive the
 * page, and the timeline shows and cancels them.
 */
export type OutboxEntryStatus = 'preparing' | 'failed';

type OutboxEntryBase = {
  id: string;
  roomId: string;
  threadId?: string;
  createdAt: number;
  status: OutboxEntryStatus;
  error?: string;
  /** How many of the entry's events the backend already has, in order. */
  issued: number;
};

export type MediaOutboxEntry = OutboxEntryBase & {
  kind: 'media';
  /**
   * Composer text at submit time: a caption on a single file, or its own text
   * event after two or more files (see `buildOutboxSendContents`).
   */
  caption?: TUploadCaption;
  /** Reply draft snapshot; the relation rides the event carrying the text (else the first file). */
  replyTo?: IReplyDraft;
  /** Frozen copy of the staged upload items. */
  items: TUploadItem[];
};

export type OutboxEntry = MediaOutboxEntry;

export type OutboxAction =
  | { type: 'ADD'; entry: OutboxEntry }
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

export type OutboxEntryInput = Omit<
  MediaOutboxEntry,
  'id' | 'kind' | 'createdAt' | 'status' | 'error' | 'issued'
>;

export const createOutboxEntry = (input: OutboxEntryInput): MediaOutboxEntry => ({
  ...input,
  kind: 'media',
  id: window.crypto.randomUUID(),
  createdAt: Date.now(),
  status: 'preparing',
  issued: 0,
});

/**
 * Drops the entry: the user withdrew what the backend does not have yet.
 * Events it already has are in the timeline, which cancels them.
 */
export const cancelOutboxEntry = (store: JotaiStore, entry: OutboxEntry): void => {
  store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
};

/** Prepares a failed entry again, from the first event the backend lacks. */
export const resumeOutboxEntry = (store: JotaiStore, entry: MediaOutboxEntry): void => {
  store.set(outboxAtom, {
    type: 'PATCH',
    id: entry.id,
    patch: { status: 'preparing', error: undefined },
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
