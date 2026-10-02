import { Atom, atom, createStore } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { IContent, MatrixClient } from 'matrix-js-sdk';

import {
  IReplyDraft,
  TUploadCaption,
  TUploadItem,
  roomUploadAtomFamily,
} from '../room/roomInputDrafts';
import { UploadStatus } from '../upload';
import { forgetOutboxEntry } from './outboxPersistence';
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
 * - `sending` — handed to `mx.sendMessage`; the entry is dropped as soon as the
 *   sends are issued, because the SDK local echo takes over from there.
 * - `failed` — terminal until the user retries.
 * - `interrupted` — restored from the persistence journal after a restart, and
 *   paused: the manager never touches it until the user presses Resume (see
 *   docs/sending.md, Restore after restart — a silent send hours after the app
 *   was closed is a footgun).
 */
export type OutboxEntryStatus =
  | 'uploading'
  | 'waitingForConnection'
  | 'finishing'
  | 'sending'
  | 'failed'
  | 'interrupted';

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

/**
 * A text (or sticker) send that was issued in a previous session and never
 * confirmed by the server, restored from the persistence journal. It is inert
 * — the manager ignores it — and only ever leaves the tray through the user's
 * Retry or Delete.
 */
export type TextOutboxEntry = OutboxEntryBase & {
  kind: 'text';
  /** The *original* transaction id: the homeserver's dedupe key on retry. */
  txnId: string;
  eventType?: string;
  content: IContent;
};

export type OutboxEntry = MediaOutboxEntry | TextOutboxEntry;

export type OutboxAction =
  | { type: 'ADD'; entry: OutboxEntry }
  // Only media entries are ever patched: a restored text entry is inert until
  // the user retries or deletes it, and both of those remove it outright.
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
        entries.map((entry) =>
          entry.id === action.id ? ({ ...entry, ...action.patch } as OutboxEntry) : entry
        )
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
 * Split a send/upload failure into "the request never got an answer" and "the
 * server answered no" (see docs/sending.md, Retries). Only the first is safe to
 * retry on its own: the second is the homeserver's verdict and repeating it
 * just repeats the rejection.
 *
 * What matrix-js-sdk 41.2.0 actually rejects with:
 * - `mx.uploadContent` (`http-api/index.ts`): `DOMException('Aborted',
 *   'AbortError')` on an explicit `cancelUpload` *and* on an XHR that ended
 *   with `status === 0` (a connection that dropped mid-flight);
 *   `Error('Timeout')` from its own 30s inactivity timer; `ConnectionError`
 *   for any other transport failure; and `parseErrorResponse(...)` —
 *   `MatrixError` (JSON body, so `errcode`) or `HTTPError` (non-JSON, so only
 *   `httpStatus`) — for `status >= 400`.
 * - `mx.sendMessage` → `authedRequest` (`http-api/fetch.ts`): rethrows an
 *   `AbortError`, wraps every other fetch failure in
 *   `ConnectionError('fetch failed')`, and uses the same `parseErrorResponse`
 *   for a non-ok response.
 *
 * | shape                                     | kind      |
 * | ----------------------------------------- | --------- |
 * | `AbortError` / `TimeoutError` DOMException | network   |
 * | `ConnectionError`                         | network   |
 * | `Error('Timeout')`                        | network   |
 * | `httpStatus >= 500` (HTTPError/MatrixError)| network  |
 * | `errcode === 'M_LIMIT_EXCEEDED'`          | network   |
 * | any other `errcode` or `httpStatus`       | server    |
 * | neither (opaque/unknown)                  | network   |
 */
export const classifySendError = (error: unknown): SendErrorKind => {
  if (typeof error !== 'object' || error === null) return 'network';
  const err = error as {
    name?: unknown;
    message?: unknown;
    errcode?: unknown;
    httpStatus?: unknown;
  };

  const name = typeof err.name === 'string' ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError' || name === 'ConnectionError') {
    return 'network';
  }
  if (typeof err.message === 'string' && err.message.trim().toLowerCase() === 'timeout') {
    return 'network';
  }

  const httpStatus = typeof err.httpStatus === 'number' ? err.httpStatus : undefined;
  // Gateway/upstream failures are transient by nature.
  if (httpStatus !== undefined && httpStatus >= 500) return 'network';

  const errcode = typeof err.errcode === 'string' && err.errcode ? err.errcode : undefined;
  // Rate limiting after the SDK has already backed off is a "come back later",
  // not a refusal.
  if (errcode === 'M_LIMIT_EXCEEDED') return 'network';

  if (errcode !== undefined || httpStatus !== undefined) return 'server';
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
 * Abort whatever is still in flight, drop the entry and forget its journal
 * record — the user withdrew the send. The manager releases the entry's upload
 * atoms when it notices the removal.
 */
export const cancelOutboxEntry = (
  mx: MatrixClient,
  store: JotaiStore,
  entry: OutboxEntry
): void => {
  if (entry.kind === 'media') {
    entry.items.forEach((item) => {
      const upload = store.get(roomUploadAtomFamily(item.file));
      if (upload.status === UploadStatus.Loading) {
        mx.cancelUpload(upload.promise);
      }
    });
  }
  forgetOutboxEntry(mx, entry);
  store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
};

/**
 * Restart a stalled entry — the automatic resume after reconnecting, the
 * explicit Retry on a failed one, and Resume on one restored from the journal.
 * Only failed uploads are reset; files that already made it keep their mxc, so
 * a retry never re-uploads them (a restored entry has no uploads at all yet).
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
