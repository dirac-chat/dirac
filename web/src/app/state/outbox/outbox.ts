import { Atom, atom, createStore } from 'jotai';
import { atomFamily } from 'jotai-family';

import {
  IReplyDraft,
  TUploadCaption,
  TUploadItem,
  roomUploadAtomFamily,
} from '../room/roomInputDrafts';
import { UploadStatus } from '../upload';
import { BackendError } from '../../../backend/client';
// Type-only: the worker client is a live object owned by the composer, never
// part of the entry data (see the registry at the bottom of this file).
import type { AnimatedThumbnailWorkerClient } from '../../workers/AnimatedThumbnailWorkerClient';

type JotaiStore = ReturnType<typeof createStore>;

/**
 * Lifecycle of an attachment-bearing message between "the user pressed send"
 * and "the SDK owns a local echo":
 *
 * - `uploading` — one or more files are still going up (or waiting for a slot).
 * - `waitingForConnection` — we are disconnected; resumed automatically.
 * - `finishing` — every file is uploaded; building the event content
 *   (dimensions, blurhash, thumbnail generation + its own upload).
 * - `sending` — handed to the backend; the entry is dropped as soon as the
 *   sends are issued, because the local echo takes over from there.
 * - `failed` — terminal until the user retries.
 */
export type OutboxEntryStatus =
  | 'uploading'
  | 'waitingForConnection'
  | 'finishing'
  | 'sending'
  | 'failed';

type OutboxEntryBase = {
  id: string;
  roomId: string;
  threadId?: string;
  createdAt: number;
  status: OutboxEntryStatus;
  error?: string;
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
  /**
   * Frozen copy of the staged upload items. The entry owns their upload atoms
   * (`roomUploadAtomFamily`, keyed by `item.file`) from submit until removal.
   */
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

export type SendErrorKind = 'network' | 'server';

/**
 * Splits a send or upload failure into "the request never got an answer" and
 * "the server answered no". Only the first is safe to retry on its own: the
 * second is the homeserver's verdict, and repeating it just repeats the
 * rejection.
 *
 * | what failed                                  | kind    |
 * | -------------------------------------------- | ------- |
 * | an abort, or no answer at all                | network |
 * | the homeserver answered 5xx                  | network |
 * | the homeserver asked to slow down            | network |
 * | any other answer of the homeserver           | server  |
 * | the backend refused the request as malformed | server  |
 * | anything else                                | network |
 */
export const classifySendError = (error: unknown): SendErrorKind => {
  if (!(error instanceof BackendError)) return 'network';
  const { matrix } = error;
  if (matrix) {
    // Gateway and upstream failures are transient by nature.
    if (matrix.status >= 500) return 'network';
    // Rate limiting is a "come back later", not a refusal.
    if (matrix.errcode === 'M_LIMIT_EXCEEDED') return 'network';
    return 'server';
  }
  if (error.code === 'bad_request' || error.code === 'not_found') return 'server';
  return 'network';
};

export type OutboxEntryInput = Omit<
  MediaOutboxEntry,
  'id' | 'kind' | 'createdAt' | 'status' | 'error'
>;

export const createOutboxEntry = (input: OutboxEntryInput): MediaOutboxEntry => ({
  ...input,
  kind: 'media',
  id: window.crypto.randomUUID(),
  createdAt: Date.now(),
  status: 'uploading',
});

/**
 * Aborts whatever is still in flight and drops the entry: the user withdrew
 * the send. The manager releases the entry's upload atoms when it notices
 * the removal.
 */
export const cancelOutboxEntry = (store: JotaiStore, entry: OutboxEntry): void => {
  entry.items.forEach((item) => {
    const upload = store.get(roomUploadAtomFamily(item.file));
    if (upload.status === UploadStatus.Loading) upload.task.cancel();
  });
  store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
};

/**
 * Restart a stalled entry — the automatic resume after reconnecting, and the
 * explicit Retry on a failed one. Only failed uploads are reset; files that
 * already made it keep their mxc, so a retry never re-uploads them.
 */
export const resumeOutboxEntry = (store: JotaiStore, entry: MediaOutboxEntry): void => {
  entry.items.forEach((item) => {
    const uploadAtom = roomUploadAtomFamily(item.file);
    if (store.get(uploadAtom).status === UploadStatus.Error) {
      store.set(uploadAtom, { reset: true });
    }
  });
  store.set(outboxAtom, {
    type: 'PATCH',
    id: entry.id,
    patch: { status: 'uploading', error: undefined },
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
