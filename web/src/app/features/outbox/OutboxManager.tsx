/* eslint-disable no-console */
import { useEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { IContent } from 'matrix-js-sdk';
import { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events';

import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { connectedAtom } from '../../state/connectionState';
import {
  MediaOutboxEntry,
  classifySendError,
  dropOutboxThumbnailClient,
  forgetMediaEntry,
  getOutboxThumbnailClient,
  outboxAtom,
  persistTextSend,
  resumeOutboxEntry,
} from '../../state/outbox';
import { TUploadItem, roomUploadAtomFamily } from '../../state/room/roomInputDrafts';
import { UploadStatus } from '../../state/upload';
import { TUploadContent, encryptFile, uploadContent } from '../../utils/matrix';
import { getMentionContent } from '../../utils/room';
import { bytesToSize } from '../../utils/common';
import {
  getAudioMsgContent,
  getFileMsgContent,
  getImageMsgContent,
  getVideoMsgContent,
} from '../room/msgContent';

// Uploads run concurrently across the whole outbox, not per entry: a burst of
// single-file messages should still saturate the pipe, and a 10-file entry
// should not.
const CONCURRENT_UPLOADS = 3;
// Matches the throttle `useBindUploadAtom` applies to card-driven uploads.
const PROGRESS_THROTTLE_MS = 200;
// A network-classified failure while we still believe we are connected gets a
// couple of quiet retries before it becomes a terminal, user-visible failure
// (spec §5.7). Offline is not this case: there the reconnect resumes us.
const RETRY_DELAYS_MS = [2000, 5000];

// Sends are fire-and-forget (the composer freed on submit), so the promise
// needs a terminal handler; the SDK echo carries the failure UI from here on.
const logSendError = (error: unknown) => {
  console.error('[Outbox] Failed to send event:', error);
};

const errorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
};

type EntryRuntime = {
  /**
   * Every file this entry has owned an upload atom for — kept separately so the
   * runtime can be torn down after the entry is gone, and additive because
   * encrypting an item swaps its `file` for the ciphertext one.
   */
  ownedFiles: Set<TUploadContent>;
  /** Item ids, for releasing this entry's animated-thumbnail worker jobs. */
  itemIds: Set<string>;
  unsubs: (() => void)[];
  building: boolean;
  built?: IContent[];
  sending: boolean;
  /** Items whose late encryption (see `ensureEncrypted`) is in flight. */
  encrypting: Set<string>;
  /** Bounded auto-retry state for network-classified failures. */
  retries: number;
  retryTimer?: number;
  /** The entry was in the terminal `failed` state on a previous tick. */
  wasFailed: boolean;
};

/**
 * Headless per-client driver for the attachment outbox. Mounted once (next to
 * `ShareTargetManager`), it owns every entry's whole lifecycle: adopting or
 * starting uploads, the concurrency cap, the per-room FIFO send gate, the
 * content build, and the hand-off to `mx.sendMessage`.
 *
 * Driving uploads from here (instead of from the upload cards, which start them
 * during render) is what lets the composer clear on submit: an entry keeps
 * uploading whether or not any card is mounted.
 */
export function OutboxManager() {
  const mx = useMatrixClient();
  const store = useStore();
  const mediaConfig = useMediaConfig();
  const maxUploadSize = mediaConfig['m.upload.size'] || Infinity;

  // Read through a ref, never a dependency: the media config resolves a moment
  // after login (Infinity → N), and re-running the main effect for that would
  // take its cleanup with it — aborting every upload and CLEARing the outbox.
  const maxUploadSizeRef = useRef(maxUploadSize);
  useEffect(() => {
    maxUploadSizeRef.current = maxUploadSize;
  }, [maxUploadSize]);

  useEffect(() => {
    const runtimes = new Map<string, EntryRuntime>();
    const progressAt = new Map<TUploadContent, number>();
    // `uploadContent` flattens every rejection into a synthetic `MatrixError`
    // (errcode = the message, no httpStatus), which is unclassifiable. Keep the
    // real rejection, which we can still see on the upload promise.
    const uploadErrors = new Map<TUploadContent, unknown>();
    let disposed = false;
    let ticking = false;
    let tickAgain = false;

    const patchEntry = (id: string, patch: Partial<Omit<MediaOutboxEntry, 'id' | 'kind'>>) =>
      store.set(outboxAtom, { type: 'PATCH', id, patch });

    // Re-entrant safe: every atom write below notifies our own subscription, so
    // a tick can be requested from inside a tick. Coalesce instead of nesting.
    const tick = () => {
      if (disposed) return;
      if (ticking) {
        tickAgain = true;
        return;
      }
      ticking = true;
      try {
        // eslint-disable-next-line no-use-before-define
        doTick();
      } finally {
        ticking = false;
        if (tickAgain) {
          tickAgain = false;
          tick();
        }
      }
    };

    const clearRetryTimer = (id: string) => {
      const runtime = runtimes.get(id);
      if (runtime?.retryTimer !== undefined) {
        window.clearTimeout(runtime.retryTimer);
        runtime.retryTimer = undefined;
      }
    };

    /**
     * The entry owns its items' animated-thumbnail jobs from submit onwards
     * (`RoomInput.handleRemoveUpload` does the same for staged items it drops),
     * so nothing else will ever cancel an unfinished job or drop a completed
     * result from the worker client's `completed` map.
     */
    const releaseThumbnails = (entryId: string, itemIds: Iterable<string>) => {
      const client = getOutboxThumbnailClient(entryId);
      if (!client) return;
      Array.from(itemIds).forEach((itemId) => {
        // `cancel` no-ops on a finished job, `forget` no-ops on a running one.
        client.cancel(itemId);
        client.forget(itemId);
      });
    };

    const disposeRuntime = (id: string) => {
      const runtime = runtimes.get(id);
      if (!runtime) return;
      clearRetryTimer(id);
      runtimes.delete(id);
      runtime.unsubs.forEach((unsub) => unsub());
      releaseThumbnails(id, runtime.itemIds);
      dropOutboxThumbnailClient(id);
      // The entry owned these upload atoms from submit until now.
      runtime.ownedFiles.forEach((file) => {
        progressAt.delete(file);
        uploadErrors.delete(file);
        roomUploadAtomFamily.remove(file);
      });
    };

    /**
     * Terminal `failed` for a server rejection; for a network-ish failure the
     * error is itself evidence that we are not really connected, so the entry
     * waits instead — with a bounded auto-retry while `connectedAtom` still
     * claims otherwise, and nothing at all when it agrees (the reconnect
     * subscription resumes it).
     */
    const failEntry = (entryId: string, error: unknown, fallback: string) => {
      const message = errorMessage(error, fallback);
      clearRetryTimer(entryId);
      const runtime = runtimes.get(entryId);

      if (classifySendError(error) === 'server') {
        patchEntry(entryId, { status: 'failed', error: message });
        return;
      }
      if (!store.get(connectedAtom)) {
        patchEntry(entryId, { status: 'waitingForConnection', error: undefined });
        return;
      }
      if (!runtime || runtime.retries >= RETRY_DELAYS_MS.length) {
        patchEntry(entryId, { status: 'failed', error: message });
        return;
      }

      const delay = RETRY_DELAYS_MS[runtime.retries];
      runtime.retries += 1;
      // Arm the timer *before* the patch: `patchEntry` notifies our own
      // subscription synchronously, and a tick that saw `waitingForConnection`
      // with no timer pending would resume the entry on the spot — no backoff.
      runtime.retryTimer = window.setTimeout(() => {
        runtime.retryTimer = undefined;
        if (disposed) return;
        // Connectivity went away in the meantime: hand back to the reconnect
        // resume rather than burning an attempt on a doomed request.
        if (!store.get(connectedAtom)) {
          tick();
          return;
        }
        const current = store.get(outboxAtom).find((entry) => entry.id === entryId);
        if (current?.kind !== 'media' || current.status !== 'waitingForConnection') return;
        resumeOutboxEntry(store, current);
      }, delay);
      patchEntry(entryId, { status: 'waitingForConnection', error: undefined });
    };

    const startUpload = (item: TUploadItem) => {
      const uploadAtom = roomUploadAtomFamily(item.file);
      uploadErrors.delete(item.file);
      uploadContent(mx, item.file, {
        hideFilename: !!item.encInfo,
        onPromise: (promise) => {
          store.set(uploadAtom, { promise });
          promise.catch((raw) => uploadErrors.set(item.file, raw));
        },
        onProgress: (progress) => {
          const now = Date.now();
          const last = progressAt.get(item.file) ?? 0;
          if (progress.loaded < progress.total && now - last < PROGRESS_THROTTLE_MS) return;
          progressAt.set(item.file, now);
          store.set(uploadAtom, { progress });
        },
        onSuccess: (mxc) => store.set(uploadAtom, { mxc }),
        onError: (error) => store.set(uploadAtom, { error }),
      });
    };

    const roomIsEncrypted = (roomId: string): boolean =>
      mx.getRoom(roomId)?.hasEncryptionStateEvent() ?? false;

    /**
     * Defense in depth. Staging normally encrypts a file the moment it is
     * chosen (`useImageCompression.materialize`, keyed off the same
     * `room.hasEncryptionStateEvent()`), but a compression-held item is staged
     * as plaintext and only materializes when the hold resolves. `submit`
     * refuses to enqueue a held item, so this should be unreachable — and if
     * some future path stages one anyway, the plaintext still never leaves the
     * device for an encrypted room.
     *
     * Async, so (like `buildContents`) it runs outside the tick's synchronous
     * discipline behind a per-item guard flag; the upload starts on the tick
     * the patch wakes.
     */
    const ensureEncrypted = (entry: MediaOutboxEntry, item: TUploadItem, runtime: EntryRuntime) => {
      if (runtime.encrypting.has(item.id)) return;
      runtime.encrypting.add(item.id);
      encryptFile(item.file).then(
        (enc) => {
          runtime.encrypting.delete(item.id);
          if (disposed) return;
          const current = store.get(outboxAtom).find((other) => other.id === entry.id);
          if (current?.kind !== 'media') return;
          patchEntry(entry.id, {
            items: current.items.map((it) =>
              it.id === item.id ? { ...it, file: enc.file, encInfo: enc.encInfo } : it
            ),
          });
        },
        (error) => {
          runtime.encrypting.delete(item.id);
          if (disposed) return;
          // A local crypto failure is not going to fix itself on a retry timer.
          patchEntry(entry.id, {
            status: 'failed',
            error: errorMessage(error, 'Could not encrypt the attachment'),
          });
        }
      );
    };

    // The `Finishing…` phase: dimensions, blurhash, thumbnail generation and
    // the thumbnail's own upload all happen in here. Deliberately `Promise.all`
    // — a build that throws must fail the entry, not silently drop one event.
    const buildContents = (entry: MediaOutboxEntry): Promise<IContent[]> => {
      const thumbnailClient = getOutboxThumbnailClient(entry.id);
      return Promise.all(
        entry.items.map((item) => {
          const upload = store.get(roomUploadAtomFamily(item.file));
          if (upload.status !== UploadStatus.Success) {
            throw new Error('Upload is no longer available');
          }
          const { mxc } = upload;
          if (item.file.type.startsWith('image')) {
            return getImageMsgContent(mx, item, mxc, thumbnailClient);
          }
          if (item.file.type.startsWith('video')) {
            return getVideoMsgContent(mx, item, mxc);
          }
          if (item.file.type.startsWith('audio')) {
            return Promise.resolve(getAudioMsgContent(item, mxc));
          }
          return Promise.resolve(getFileMsgContent(item, mxc));
        })
      );
    };

    const issueSends = (entry: MediaOutboxEntry, contents: IContent[]) => {
      const { caption, replyTo, roomId, threadId } = entry;
      // The composer text rides on the first attachment, and the reply relation
      // goes on that same event — so a reply + image is a single message, not
      // two events (which would fire reply-triggered bots twice). No caption
      // (image-only) keeps the legacy "reply on the first file".
      const captionIndex = caption ? 0 : -1;
      const replyIndex = captionIndex >= 0 ? captionIndex : 0;

      const sends = contents.map((baseContent, index) => {
        const content: IContent = { ...baseContent };
        if (index === captionIndex && caption) {
          // `filename` (set by the content builders) stays the file name, so a
          // differing `body` renders as a caption on spec-compliant clients.
          content.body = caption.body;
          if (caption.formattedBody !== undefined) {
            content.format = 'org.matrix.custom.html';
            content.formatted_body = caption.formattedBody;
          }
          if (caption.mentions) {
            content['m.mentions'] = caption.mentions;
          }
        }
        if (index === replyIndex && replyTo) {
          content['m.relates_to'] = {
            'm.in_reply_to': {
              event_id: replyTo.eventId,
            },
          };
          if (!caption && replyTo.userId !== mx.getUserId()) {
            content['m.mentions'] = getMentionContent([replyTo.userId], false);
          }
        }
        const txnId = mx.makeTxnId();
        // Journal hand-off: from here the entry is indistinguishable from a
        // plain text send — a built content plus a txn id — so it rides the
        // text-record mechanism, which covers a crash between `sendMessage` and
        // the server's confirmation. `sourceEntryId` is what lets the restore
        // recognize the media record these replaced.
        persistTextSend(mx, { txnId, roomId, threadId, content, sourceEntryId: entry.id });
        return { txnId, content };
      });

      // Strict order: *every* text record is written, then the sends are
      // issued, then the media record goes. A crash anywhere in between leaves
      // the media record next to a complete set of text records, and the
      // restore drops the media record in favor of them — whereas journaling
      // each record next to its own `sendMessage` would let a crash mid-loop
      // lose an event the media record no longer covers.
      sends.forEach(({ txnId, content }) => {
        if (threadId) {
          mx.sendMessage(roomId, threadId, content as RoomMessageEventContent, txnId).catch(
            logSendError
          );
        } else {
          mx.sendMessage(roomId, content as RoomMessageEventContent, txnId).catch(logSendError);
        }
      });

      // The media record has done its job: its files are uploaded and its
      // events are journaled individually.
      forgetMediaEntry(mx, entry.id);
    };

    const ensureRuntime = (entry: MediaOutboxEntry): EntryRuntime => {
      let runtime = runtimes.get(entry.id);
      if (!runtime) {
        runtime = {
          ownedFiles: new Set(),
          itemIds: new Set(),
          unsubs: [],
          building: false,
          sending: false,
          encrypting: new Set(),
          retries: 0,
          wasFailed: false,
        };
        runtimes.set(entry.id, runtime);
      }
      const current = runtime;
      // Upload progress lives in its own atoms, so the entry list alone would
      // never wake us when a file finishes. Re-run every tick because late
      // encryption swaps an item's file for a brand new one.
      entry.items.forEach((item) => {
        current.itemIds.add(item.id);
        if (current.ownedFiles.has(item.file)) return;
        current.ownedFiles.add(item.file);
        current.unsubs.push(store.sub(roomUploadAtomFamily(item.file), tick));
      });
      return current;
    };

    function doTick() {
      const entries = store.get(outboxAtom);
      const connected = store.get(connectedAtom);
      const maxUploadSizeNow = maxUploadSizeRef.current;

      runtimes.forEach((_runtime, id) => {
        if (!entries.some((entry) => entry.id === id)) disposeRuntime(id);
      });

      let activeUploads = 0;
      entries.forEach((entry) => {
        if (entry.kind !== 'media') return;
        entry.items.forEach((item) => {
          if (store.get(roomUploadAtomFamily(item.file)).status === UploadStatus.Loading) {
            activeUploads += 1;
          }
        });
      });

      entries.forEach((entry, index) => {
        // Restored text entries are inert: they have nothing to upload, nothing
        // to build, and only ever move when the user retries or deletes them.
        if (entry.kind !== 'media') return;

        const runtime = ensureRuntime(entry);

        // Restored from the journal and paused until the user says Resume
        // (spec §4.2): never auto-resumed, however connected we are.
        if (entry.status === 'interrupted') return;

        // Terminal until the user presses Retry.
        if (entry.status === 'failed') {
          runtime.wasFailed = true;
          return;
        }
        if (runtime.wasFailed) {
          // Only an explicit Retry can leave the terminal state, and a manual
          // retry starts the auto-retry budget over.
          runtime.wasFailed = false;
          runtime.retries = 0;
        }

        if (entry.status === 'waitingForConnection') {
          // A pending auto-retry timer owns the resume: the failure itself, not
          // the connection state, is what put us here.
          if (runtime.retryTimer !== undefined) return;
          // The user's intent to send was given and never withdrawn, so this is
          // a resumption, not a resend: no confirmation needed.
          if (connected) resumeOutboxEntry(store, entry);
          return;
        }

        if (!connected && (entry.status === 'uploading' || entry.status === 'finishing')) {
          patchEntry(entry.id, { status: 'waitingForConnection' });
          return;
        }

        if (entry.status === 'uploading') {
          // Unreachable safety net: `submit` refuses to enqueue an oversize
          // item so the card's "Compress to send" rescue stays reachable.
          const oversized = entry.items.find((item) => item.file.size >= maxUploadSizeNow);
          if (oversized) {
            patchEntry(entry.id, {
              status: 'failed',
              error: `A file exceeds the maximum upload size of ${bytesToSize(maxUploadSizeNow)}`,
            });
            return;
          }

          const uploads = entry.items.map((item) => store.get(roomUploadAtomFamily(item.file)));
          const errored = uploads.find((upload) => upload.status === UploadStatus.Error);
          if (errored?.status === UploadStatus.Error) {
            failEntry(
              entry.id,
              uploadErrors.get(errored.file) ?? errored.error,
              errored.error.message || 'Upload failed'
            );
            return;
          }

          entry.items.forEach((item, itemIndex) => {
            // Idle only: an upload the staged card already started is adopted
            // as-is — restarting it would throw away real progress.
            if (uploads[itemIndex].status !== UploadStatus.Idle) return;
            // Same refusal the upload card makes: a held item's `file` is still
            // the unconverted, unencrypted staging blob. `submit` already
            // refuses to enqueue one, so this is belt and suspenders.
            if (item.compression?.held === true) return;
            if (roomIsEncrypted(entry.roomId) && !item.encInfo) {
              ensureEncrypted(entry, item, runtime);
              return;
            }
            if (activeUploads >= CONCURRENT_UPLOADS) return;
            activeUploads += 1;
            startUpload(item);
          });

          if (uploads.every((upload) => upload.status === UploadStatus.Success)) {
            patchEntry(entry.id, { status: 'finishing' });
          }
          return;
        }

        if (entry.status === 'finishing') {
          if (!runtime.built) {
            if (!runtime.building) {
              runtime.building = true;
              const onBuildError = (error: unknown) => {
                runtime.building = false;
                failEntry(entry.id, error, 'Could not prepare the message');
              };
              try {
                // `buildContents` can reject *or* throw synchronously (the
                // `throw` inside its `items.map` runs before `Promise.all`
                // returns), and an escaped throw would leave `building` set —
                // wedging the entry in `finishing` forever — and propagate out
                // through the jotai subscriber. Both routes fail the entry.
                buildContents(entry).then((contents) => {
                  runtime.building = false;
                  runtime.built = contents;
                  // The thumbnail results have been consumed; nothing else will
                  // ever read them off the worker client.
                  releaseThumbnails(entry.id, runtime.itemIds);
                  tick();
                }, onBuildError);
              } catch (error) {
                onBuildError(error);
              }
            }
            return;
          }

          // FIFO among entries of the same room: an earlier entry that is still
          // going has not been issued yet, so timeline order would break. A
          // failed one never blocks (Discord semantics) — and entries leave the
          // list the moment their sends are issued, which is what unblocks this.
          // A paused (restored) entry never blocks either: it is waiting on the
          // user, not on the network, and could hold the queue for hours.
          const blocked = entries.some(
            (other, otherIndex) =>
              otherIndex < index &&
              other.kind === 'media' &&
              other.roomId === entry.roomId &&
              other.status !== 'failed' &&
              other.status !== 'interrupted'
          );
          if (blocked || runtime.sending) return;

          runtime.sending = true;
          patchEntry(entry.id, { status: 'sending' });
          issueSends(entry, runtime.built);
          // `sendMessage` adds the local echo synchronously, so the timeline is
          // already showing the message: keeping the card up would double it.
          store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
        }
      });
    }

    const unsubEntries = store.sub(outboxAtom, tick);
    const unsubConnected = store.sub(connectedAtom, tick);
    tick();

    return () => {
      disposed = true;
      unsubEntries();
      unsubConnected();
      // Client swap / logout / unmount: nothing may outlive the session
      // (entries hold plaintext media for encrypted rooms).
      store.get(outboxAtom).forEach((entry) => {
        if (entry.kind === 'media') {
          entry.items.forEach((item) => {
            const upload = store.get(roomUploadAtomFamily(item.file));
            if (upload.status === UploadStatus.Loading) mx.cancelUpload(upload.promise);
          });
        }
        disposeRuntime(entry.id);
      });
      store.set(outboxAtom, { type: 'CLEAR' });
    };
  }, [mx, store]);

  return null;
}
