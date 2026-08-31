import { Atom, atom, createStore } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { MatrixClient } from 'matrix-js-sdk';

import {
  IReplyDraft,
  TUploadCaption,
  TUploadItem,
  roomUploadAtomFamily,
} from '../room/roomInputDrafts';
import { UploadStatus } from '../upload';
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
 */
export type OutboxEntryStatus =
  | 'uploading'
  | 'waitingForConnection'
  | 'finishing'
  | 'sending'
  | 'failed';

export type OutboxEntry = {
  id: string;
  roomId: string;
  threadId?: string;
  createdAt: number;
  /** Composer text at submit time; folded onto the first item's event. */
  caption?: TUploadCaption;
  /** Reply draft snapshot; the relation rides the captioned (or first) event. */
  replyTo?: IReplyDraft;
  /**
   * Frozen copy of the staged upload items. The entry owns their upload atoms
   * (`roomUploadAtomFamily`, keyed by `item.file`) from submit until removal.
   */
  items: TUploadItem[];
  status: OutboxEntryStatus;
  error?: string;
};

export type OutboxAction =
  | { type: 'ADD'; entry: OutboxEntry }
  | { type: 'PATCH'; id: string; patch: Partial<Omit<OutboxEntry, 'id'>> }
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
 * Split a send/upload failure into "the request never got an answer" and "the
 * server answered no" (spec §5.7). Only the first is safe to retry on its own:
 * the second is the homeserver's verdict and repeating it just repeats the
 * rejection.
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
  // Gateway/upstream failures are transient by nature (spec §5.7).
  if (httpStatus !== undefined && httpStatus >= 500) return 'network';

  const errcode = typeof err.errcode === 'string' && err.errcode ? err.errcode : undefined;
  // Rate limiting after the SDK has already backed off is a "come back later",
  // not a refusal (spec §5.7).
  if (errcode === 'M_LIMIT_EXCEEDED') return 'network';

  if (errcode !== undefined || httpStatus !== undefined) return 'server';
  return 'network';
};

export type OutboxEntryInput = Omit<OutboxEntry, 'id' | 'createdAt' | 'status' | 'error'>;

export const createOutboxEntry = (input: OutboxEntryInput): OutboxEntry => ({
  ...input,
  id: window.crypto.randomUUID(),
  createdAt: Date.now(),
  status: 'uploading',
});

/**
 * Abort whatever is still in flight and drop the entry. The manager releases
 * the entry's upload atoms when it notices the removal.
 */
export const cancelOutboxEntry = (
  mx: MatrixClient,
  store: JotaiStore,
  entry: OutboxEntry
): void => {
  entry.items.forEach((item) => {
    const upload = store.get(roomUploadAtomFamily(item.file));
    if (upload.status === UploadStatus.Loading) {
      mx.cancelUpload(upload.promise);
    }
  });
  store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
};

/**
 * Restart a stalled entry — both the automatic resume after reconnecting and
 * the explicit Retry on a failed one. Only failed uploads are reset; files that
 * already made it keep their mxc, so a retry never re-uploads them.
 */
export const resumeOutboxEntry = (store: JotaiStore, entry: OutboxEntry): void => {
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
