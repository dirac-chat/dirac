/* eslint-disable no-console */
import { useEffect } from 'react';
import { useStore } from 'jotai';
import { backendRuns } from '../../host/ways';

import {
  useAccount,
  useBackend,
  useCommand,
  useSignIn,
  useStreamItem,
} from '../../../backend/hooks';
import { isHostFile } from '../../../backend/hostFile';
import { BackendError } from '../../../backend/client';
import {
  Focus,
  JsonValue,
  SendAttachmentParams,
  UploadProgress,
} from '../../../backend/protocol.gen';
import {
  MediaOutboxEntry,
  OutboxEntryStatus,
  OutboxFailure,
  dropOutboxThumbnailClient,
  getOutboxThumbnailClient,
  isToBeSent,
  outboxAtom,
} from '../../state/outbox';
import {
  JournalRecord,
  MAX_JOURNAL_BYTES,
  OtherTabSubmission,
  announceSubmissions,
  deleteJournalRecord,
  journalBytes,
  journalError,
  markJournalIssued,
  markJournalWithdrawn,
  newJournalRecord,
  onSubmissionsAnnounced,
  otherTabsSubmissions,
  putJournalRecord,
  releaseJournalRecords,
  tabGone,
  takeJournalRecords,
} from '../../state/outbox/journal';
import { MsgContent, buildOutboxSendContents } from '../../state/outbox/sends';
import {
  anyFilesWaiting,
  roomUploadAtomFamily,
  TUploadItem,
} from '../../state/room/roomInputDrafts';
import { goesAsAgreed, reloadStage } from '../../state/updateCarry';
import type { TUploadContent } from '../../utils/matrix';
import { PreparedAttachment, prepareAttachment } from '../room/msgContent';
import { usePushNotice } from '../../hooks/useNotice';
import { noticePlace } from '../../state/notices';
import { useAppBackend } from '../../components/BackendLoader';
import { directRetryDelay } from './directRetry';
import { StagedAttachment, StagedFiles, stageAttachment } from './stagedFiles';
import {
  parkEntries,
  sessionRefused,
  shownRefused,
  takeParkedEntries,
  untilSessionBack,
} from './sessionRefusal';
import { followSendsInHand, setSendsInHand } from '../../utils/desktop';
import { noteSendsInHand, someSendsInHand } from '../../utils/updateHold';

/**
 * In a browser the send queue keeps a file in IndexedDB until it is uploaded,
 * as one value, which Chromium refuses above about 126 MiB. A file larger than
 * this is uploaded straight away instead (see `direct` below). The apps and a
 * Dirac server keep files in SQLite, which takes them; they only go direct
 * when storing fails.
 */
const DIRECT_BYTES = 100 * 1024 * 1024;

/**
 * How often an entry waiting behind another tab's looks again, in case a
 * word from that tab was missed: the journal is what counts.
 */
const OTHER_TABS_RECHECK_MS = 5_000;

/** How often the card hears how far a direct upload got. */
const PROGRESS_INTERVAL_MS = 250;

const errorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
};

/** The homeserver takes no file this large. */
const isTooLarge = (error: unknown): boolean =>
  error instanceof BackendError &&
  (error.matrix?.status === 413 || error.matrix?.errcode === 'M_TOO_LARGE');

/** This device could not keep the file until it is uploaded. */
const isStorageRefusal = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'storage';

const isCancelled = (error: unknown): boolean =>
  error instanceof BackendError && error.code === 'cancelled';

/**
 * Takes the reply relation out of a content, for the backend to add: in a
 * thread it also needs the thread relation, which it builds around the reply.
 */
const splitReply = (content: MsgContent): { content: MsgContent; replyTo?: string } => {
  const relation = content['m.relates_to'] as
    | { 'm.in_reply_to'?: { event_id?: string } }
    | undefined;
  const replyTo = relation?.['m.in_reply_to']?.event_id;
  if (!replyTo || Object.keys(relation).length !== 1) return { content };
  const rest = { ...content };
  delete rest['m.relates_to'];
  return { content: rest, replyTo };
};

/** A journal record of an entry, without the files the backend has. */
const recordOf = (
  account: string,
  deviceId: string,
  signIn: string | undefined,
  entry: MediaOutboxEntry
): JournalRecord =>
  newJournalRecord(account, deviceId, entry.id, {
    signIn,
    withdrawn: !isToBeSent(entry) || undefined,
    kind: entry.kind,
    roomId: entry.roomId,
    threadId: entry.threadId,
    showHidden: entry.showHidden,
    draftThreadId: entry.draftThreadId,
    createdAt: entry.createdAt,
    txnIds: entry.txnIds,
    issued: entry.issued,
    caption: entry.caption,
    draftFragment: entry.draftFragment,
    replyTo: entry.replyTo,
    files: entry.items.map((item, index) => ({
      id: item.id,
      blob: index < entry.issued ? undefined : item.file,
      name: 'name' in item.file ? item.file.name : 'file',
      type: item.file.type,
      metadata: item.metadata,
    })),
    text: entry.text,
  });

const statusOf = (record: JournalRecord): OutboxEntryStatus => {
  if (record.withdrawn) return 'withdrawn';
  return record.recovered ? 'failed' : 'preparing';
};

/** An entry taken up again from its record. */
const entryOf = (record: JournalRecord): MediaOutboxEntry => ({
  id: record.entryId,
  kind: record.kind,
  roomId: record.roomId,
  threadId: record.threadId,
  showHidden: record.showHidden,
  draftThreadId: record.draftThreadId,
  createdAt: record.createdAt,
  restored: true,
  status: statusOf(record),
  issued: record.issued,
  txnIds: record.txnIds,
  journal: 'written',
  caption: record.caption,
  draftFragment: record.draftFragment,
  replyTo: record.replyTo,
  text: record.text,
  items: record.files.map((file): TUploadItem => {
    // A file the backend has is not needed again; its place is kept.
    const content = file.blob ?? new File([], file.name, { type: file.type });
    const named =
      content instanceof File ? content : new File([content], file.name, { type: file.type });
    return {
      id: file.id,
      file: named,
      originalFile: named,
      metadata: file.metadata,
      encInfo: undefined,
      animatedThumbnail: { status: 'idle' },
    };
  }),
});

/**
 * Headless per-client driver for messages on their way to the send queue.
 * Mounted once (next to `ShareTargetManager`), it prepares each submitted
 * entry (file details, blurhash, thumbnails) and hands its files, then its
 * text, to the backend's send queue, in order. From there the queue uploads,
 * encrypts and sends, across restarts, and the timeline shows each file with
 * its progress.
 *
 * Entries of one room go one after the other, so their events keep the order
 * they were submitted in; a failed entry holds the ones after it until it is
 * retried or removed. Each entry is written down when it is submitted and
 * taken up again at the next start (see `journal.ts`).
 */
/** How many managers of this tab work for each account. */
const working = new Map<string, number>();

export function OutboxManager() {
  const command = useCommand();
  const backend = useBackend();
  const account = useAccount();
  const deviceId = useStreamItem('accounts', {}, undefined, account)?.deviceId;
  const signIn = useSignIn();
  const pushNotice = usePushNotice();
  const ownUserId = account;
  const store = useStore();
  const { accounts } = useAppBackend();

  useEffect(() => {
    // Records belong to a session; without its device ID nothing is written
    // or taken up, and entries wait.
    if (!deviceId) return undefined;
    let disposed = false;
    const stopped = new AbortController();
    working.set(account, (working.get(account) ?? 0) + 1);
    // Nothing is handed over before what an earlier run left is taken up.
    let recovered = false;
    // Entries being worked on, by ID.
    const running = new Set<string>();
    // The item IDs and files of every entry seen, for releasing their
    // animated-thumbnail jobs and upload-family entries once the entry is gone.
    const known = new Map<string, Array<{ id: string; file: TUploadContent }>>();
    // The journal writes of each entry, one after the other.
    const writes = new Map<string, Promise<void>>();
    // Entries whose record is not to be kept, from the moment they leave.
    const finished = new Set<string>();
    // Entries the user took back, kept for them.
    const takenBack = new Set<string>();
    // The progress name of each entry's direct upload under way.
    const directs = new Map<string, string>();

    const chain = (id: string, write: () => Promise<void>): Promise<void> => {
      const next = (writes.get(id) ?? Promise.resolve()).then(write).catch(journalError);
      writes.set(id, next);
      return next;
    };

    /**
     * The entry owned its items' animated-thumbnail jobs from submit onwards
     * (`RoomInput.handleRemoveUpload` does the same for staged items it drops),
     * so nothing else will ever cancel an unfinished job or drop a finished
     * result from the worker client.
     */
    const release = (entryId: string) => {
      const client = getOutboxThumbnailClient(entryId);
      (known.get(entryId) ?? []).forEach(({ id, file }) => {
        client?.cancel(id);
        client?.forget(id);
        roomUploadAtomFamily.remove(file);
      });
      known.delete(entryId);
      dropOutboxThumbnailClient(entryId);
    };

    const current = (id: string): MediaOutboxEntry | undefined =>
      store.get(outboxAtom).find((entry) => entry.id === id);
    /** Whether the entry is still to go: neither gone nor taken back. */
    const going = (id: string): boolean => {
      const entry = current(id);
      return !!entry && isToBeSent(entry);
    };

    const patchEntry = (id: string, patch: Partial<Omit<MediaOutboxEntry, 'id' | 'kind'>>) => {
      if (current(id)) store.set(outboxAtom, { type: 'PATCH', id, patch });
    };

    /**
     * Writes a new entry down, so that a restart finds it. A file shared to
     * the app is not: the page has none of its bytes to write, and its copy
     * does not outlast the app.
     */
    const journal = (entry: MediaOutboxEntry) => {
      if (
        journalBytes(entry.items.map((item) => item.file)) > MAX_JOURNAL_BYTES ||
        entry.items.some((item) => isHostFile(item.file))
      ) {
        patchEntry(entry.id, { journal: 'unwritten' });
        return;
      }
      const record = recordOf(account, deviceId, signIn, entry);
      chain(entry.id, async () => {
        if (finished.has(entry.id)) return;
        try {
          await putJournalRecord(record);
          patchEntry(entry.id, { journal: 'written' });
          announceSubmissions(account);
        } catch (error) {
          journalError(error);
          patchEntry(entry.id, { journal: 'unwritten' });
        }
      });
    };

    const cancelUpload = (progress: string) => {
      command('media.cancelUpload', { progress }).catch(() => undefined);
    };

    /**
     * The entry is gone from the card: the user withdrew it, or the backend
     * has all of it. Its record goes; an event it was handing over at that
     * moment, or a file it was uploading, is called back.
     */
    const leave = (entryId: string) => {
      release(entryId);
      finished.add(entryId);
      chain(entryId, () => deleteJournalRecord(account, entryId, signIn)).then(() =>
        announceSubmissions(account)
      );
      const progress = directs.get(entryId);
      if (progress) cancelUpload(progress);
    };

    /**
     * The user took the entry back, and it waits on its card for them: it
     * stops as when it leaves, and a restart finds it waiting.
     */
    const takeBack = (entryId: string) => {
      if (takenBack.has(entryId)) return;
      takenBack.add(entryId);
      chain(entryId, async () => {
        if (!finished.has(entryId)) await markJournalWithdrawn(account, entryId, signIn);
      }).then(() => announceSubmissions(account));
      const progress = directs.get(entryId);
      if (progress) cancelUpload(progress);
    };

    /** Calls back an event handed over to the backend after its entry was withdrawn. */
    const callBack = (entry: MediaOutboxEntry, focus: Focus, txnId: string) => {
      command('timeline.cancel', {
        roomId: entry.roomId,
        focus,
        showHidden: entry.showHidden ?? false,
        itemId: txnId,
      })
        .then(({ cancelled }) => {
          if (cancelled) return;
          pushNotice('Too late to cancel: the message was already being sent', 'info', {
            place: noticePlace(account, signIn, entry.roomId),
          });
        })
        .catch((error) => console.error('[Outbox] Could not call a message back:', error));
    };

    /**
     * Uploads a file straight away, as this device cannot keep it until it
     * is uploaded, and hands its event over once it is up. Progress shows on
     * the card, which can cancel it; a restart starts it over, when the entry
     * is written down, and loses it otherwise.
     */
    const sendDirect = async (
      entry: MediaOutboxEntry,
      index: number,
      params: SendAttachmentParams
    ) => {
      const progress = `${entry.id}:${index}`;
      directs.set(entry.id, progress);
      let last = 0;
      patchEntry(entry.id, { direct: { index, loaded: 0, total: 0 } });
      const stopListening = backend.onEvent((event) => {
        if (event.kind !== 'uploadProgress' || event.account !== account) return;
        const data = event.data as UploadProgress;
        if (data.progress !== progress) return;
        const now = Date.now();
        if (now - last < PROGRESS_INTERVAL_MS && data.current < data.total) return;
        last = now;
        patchEntry(entry.id, { direct: { index, loaded: data.current, total: data.total } });
      });
      try {
        await command('timeline.sendAttachment', { ...params, direct: progress });
      } catch (error) {
        // Given up on here, it could still go out after the card says it
        // failed.
        if (error instanceof BackendError && error.code === 'timeout') cancelUpload(progress);
        throw error;
      } finally {
        stopListening();
        directs.delete(entry.id);
        patchEntry(entry.id, { direct: undefined });
      }
    };

    /**
     * Hands one event of the entry to the backend. Answers false when the
     * entry was withdrawn before the backend had the event.
     */
    const issue = async (
      entry: MediaOutboxEntry,
      content: MsgContent,
      prepared: PreparedAttachment | undefined,
      index: number
    ): Promise<boolean> => {
      const focus: Focus = entry.threadId ? { t: 'thread', rootId: entry.threadId } : { t: 'live' };
      const wanted = () => !disposed && going(entry.id);
      // The user withdrew it. A manager that went (another account shown, a
      // logout) leaves what the backend has: the record stays for the next
      // start, which hands it over again under the same ID.
      const withdrawn = () => !disposed && !going(entry.id);
      const txnId = entry.txnIds[index];
      const { content: body, replyTo } = splitReply(content);
      const item = entry.items[index];
      if (!prepared || !item) {
        await command('timeline.send', {
          roomId: entry.roomId,
          focus,
          showHidden: entry.showHidden ?? false,
          content: body as JsonValue,
          eventType: entry.text?.eventType,
          replyTo,
          txnId,
        });
        if (withdrawn()) callBack(entry, focus, txnId);
        return wanted();
      }
      const { file } = item;
      const mimeType = file.type || 'application/octet-stream';
      const { thumbnail } = prepared;
      type Staged = StagedAttachment;
      // What this event staged and no command took is dropped once it is
      // handed over, withdrawn or failed, and before it is staged again.
      const files = new StagedFiles({
        stage: (blob) => backend.stage(blob, account),
        discard: (ref) => backend.discard(ref, account),
      });
      /** Stages the file and its thumbnail for one call: the backend takes what it is given. */
      const stage = (): Promise<Staged | undefined> => {
        files.release();
        return stageAttachment(files, file, thumbnail?.blob, wanted);
      };
      const paramsOf = (staged: Staged): SendAttachmentParams => ({
        roomId: entry.roomId,
        focus,
        showHidden: entry.showHidden ?? false,
        file: staged.file,
        filename: (body.filename as string | undefined) ?? ('name' in file ? file.name : 'file'),
        mimeType,
        content: body as JsonValue,
        thumbnail:
          thumbnail && staged.thumbnail
            ? {
                file: staged.thumbnail,
                mimeType: thumbnail.mimeType,
                width: thumbnail.width,
                height: thumbnail.height,
              }
            : undefined,
        replyTo,
        txnId,
      });
      /**
       * Uploads the file straight away, and again after an error that may
       * pass (a lost connection, a failing homeserver). Answers false when
       * the entry was withdrawn meanwhile.
       */
      const direct = async (first: Staged): Promise<boolean> => {
        let staged = first;
        for (let retries = 0; ; retries += 1) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await sendDirect(entry, index, paramsOf(staged));
            return true;
          } catch (error) {
            const delay = directRetryDelay(error, retries);
            if (delay === undefined || !wanted()) throw error;
            console.warn(`[Outbox] Uploading a file failed, trying again in ${delay} ms:`, error);
            patchEntry(entry.id, { retryAt: Date.now() + delay });
            // eslint-disable-next-line no-await-in-loop
            await new Promise((resolve) => {
              setTimeout(resolve, delay);
            });
            patchEntry(entry.id, { retryAt: undefined });
            if (!wanted()) return false;
            // eslint-disable-next-line no-await-in-loop
            const again = await stage();
            if (!again) return false;
            staged = again;
          }
        }
      };
      try {
        const staged = await stage();
        if (!staged) return false;
        if (backendRuns() === 'page' && file.size > DIRECT_BYTES) {
          if (!(await direct(staged))) return false;
        } else {
          try {
            await command('timeline.sendAttachment', paramsOf(staged));
          } catch (error) {
            if (!isStorageRefusal(error)) throw error;
            // The backend took the staged files; they are staged again.
            if (!wanted()) return false;
            const again = await stage();
            if (!again) return false;
            if (!(await direct(again))) return false;
          }
        }
      } catch (error) {
        // A direct upload the card canceled.
        if (isCancelled(error) && !wanted()) return false;
        throw error;
      } finally {
        files.release();
      }
      if (withdrawn()) callBack(entry, focus, txnId);
      return wanted();
    };

    const run = async (entry: MediaOutboxEntry) => {
      running.add(entry.id);
      try {
        let sends: MsgContent[];
        if (entry.kind === 'text' && entry.text) {
          const { content, replyTo } = entry.text;
          sends = [
            replyTo
              ? { ...content, 'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } } }
              : content,
          ];
        } else {
          // What goes on each file besides what the file says of itself.
          sends = buildOutboxSendContents(
            entry,
            entry.items.map(() => ({})),
            ownUserId
          );
        }
        for (let index = entry.issued; index < sends.length; index += 1) {
          // Withdrawn meanwhile: what the backend has is in the timeline.
          if (disposed || !going(entry.id)) return;
          // Each file in its turn: many at once would keep the page busy,
          // and in memory, long before the first of them goes.
          const item = entry.items[index];
          const prepared =
            // eslint-disable-next-line no-await-in-loop
            item && (await prepareAttachment(item, getOutboxThumbnailClient(entry.id)));
          if (disposed || !going(entry.id)) return;
          const content = { ...prepared?.content, ...sends[index] };
          // eslint-disable-next-line no-await-in-loop
          const handed = await issue(entry, content, prepared, index);
          if (!handed) return;
          patchEntry(entry.id, { issued: index + 1 });
          const issued = index + 1;
          chain(entry.id, async () => {
            if (!finished.has(entry.id)) await markJournalIssued(account, entry.id, issued, signIn);
          });
        }
        if (!disposed) {
          store.set(outboxAtom, { type: 'REMOVE', id: entry.id });
          entry.onAccepted?.();
        }
      } catch (error) {
        if (sessionRefused(error) && !disposed && going(entry.id)) {
          // The homeserver refused the session as it went, and may take it
          // again: the entry waits as it is, and goes on from where it was
          // once the session is back. The account shows the session as
          // ended meanwhile.
          const outcome = await untilSessionBack(accounts, account, signIn, stopped.signal);
          if (outcome !== 'unshown') return;
        }
        console.error('[Outbox] Could not hand a message over:', error);
        if (!disposed && going(entry.id)) {
          const failure: OutboxFailure = isTooLarge(error) ? 'tooLarge' : 'other';
          patchEntry(entry.id, {
            status: 'failed',
            failure,
            error: errorMessage(error, 'Could not prepare the message'),
          });
        }
      } finally {
        running.delete(entry.id);
      }
    };

    /** Whether closing the page now would lose a message. */
    const inHand = () =>
      store.get(outboxAtom).some((entry) => entry.journal !== 'written' || !!entry.direct);
    const stopAnsweringInHand = followSendsInHand(inHand);
    let reported = false;
    const report = () => {
      const now = inHand();
      if (now === reported) return;
      reported = now;
      noteSendsInHand(account, now);
      // The app is told for all accounts at once: one that is done says
      // nothing about another.
      setSendsInHand(someSendsInHand());
    };

    // Entries waiting behind another tab's earlier message to their room, and
    // those being looked at; the other tabs watched until they are gone.
    const held = new Set<string>();
    const checking = new Set<string>();
    const watched = new Map<string, AbortController>();
    let recheckTimer: ReturnType<typeof setInterval> | undefined;
    // When this tab last took up what a closed tab left, for a message
    // waiting behind it; at most once per recheck period.
    let tookUpLeftAt = 0;

    const lookAtOtherTabs = (): Promise<OtherTabSubmission[]> =>
      otherTabsSubmissions(account).catch((error) => {
        journalError(error);
        return [];
      });

    /** Looks again at every waiting entry. */
    const recheck = () => {
      if (disposed) return;
      held.clear();
      if (recheckTimer !== undefined) {
        clearInterval(recheckTimer);
        recheckTimer = undefined;
      }
      // eslint-disable-next-line no-use-before-define
      tick();
    };

    /**
     * Hands the entry over once no other open tab has an earlier message to
     * its room still on its way, a failed one included. A tab that goes lets
     * the entry go at once; the next tab to look takes up what it left.
     */
    const admit = (entry: MediaOutboxEntry) => {
      checking.add(entry.id);
      lookAtOtherTabs().then((others) => {
        checking.delete(entry.id);
        if (disposed) return;
        const now = current(entry.id);
        if (!now || now.status !== 'preparing' || running.has(now.id)) return;
        const ahead = others.filter(
          (other) => other.roomId === now.roomId && other.createdAt < now.createdAt
        );
        if (ahead.length > 0) {
          held.add(now.id);
          if (!now.heldElsewhere) patchEntry(now.id, { heldElsewhere: true });
          ahead.forEach((other) => {
            // eslint-disable-next-line no-use-before-define
            if (!other.left) watchTab(other.tabId);
          });
          recheckTimer ??= setInterval(recheck, OTHER_TABS_RECHECK_MS);
          // What a closed tab left goes first, from here.
          if (
            ahead.some((other) => other.left) &&
            Date.now() - tookUpLeftAt > OTHER_TABS_RECHECK_MS
          ) {
            tookUpLeftAt = Date.now();
            // eslint-disable-next-line no-use-before-define
            takeUp().finally(recheck);
          }
          return;
        }
        // eslint-disable-next-line no-use-before-define
        run(now).then(tick);
        if (now.heldElsewhere) patchEntry(now.id, { heldElsewhere: false });
      });
    };

    const tick = () => {
      if (disposed) return;
      const entries = store.get(outboxAtom);
      const ids = new Set(entries.map((entry) => entry.id));
      Array.from(known.keys()).forEach((id) => {
        if (!ids.has(id)) leave(id);
      });
      entries.forEach((entry, index) => {
        if (!known.has(entry.id) && entry.journal === 'pending') journal(entry);
        known.set(
          entry.id,
          entry.items.map((item) => ({ id: item.id, file: item.file }))
        );
        if (!isToBeSent(entry)) takeBack(entry.id);
        if (!recovered || entry.status !== 'preparing' || running.has(entry.id)) return;
        // One entry of a room at a time, in submission order. A failed one
        // holds the ones after it: nothing overtakes what was sent first.
        const blocked = entries.some(
          (other, otherIndex) =>
            otherIndex < index && other.roomId === entry.roomId && isToBeSent(other)
        );
        if (blocked || held.has(entry.id) || checking.has(entry.id)) return;
        admit(entry);
      });
      report();
    };

    // What this sign-in was sending when the homeserver refused its session.
    const parked = takeParkedEntries(account, signIn);
    if (parked.length > 0) store.set(outboxAtom, { type: 'RESTORE', entries: parked });

    const unsubEntries = store.sub(outboxAtom, tick);
    tick();

    // What an earlier run of this session left on its way.
    const takeUp = () =>
      takeJournalRecords(account, deviceId, signIn)
        .then((records) => {
          if (disposed) return;
          const done = records.filter((record) => record.issued >= record.txnIds.length);
          done.forEach((record) => {
            deleteJournalRecord(account, record.entryId, signIn).catch(journalError);
          });
          // Never this run's own entries, under way or just done.
          const left = records.filter(
            (record) =>
              record.issued < record.txnIds.length &&
              !known.has(record.entryId) &&
              !finished.has(record.entryId)
          );
          if (left.length > 0) {
            store.set(outboxAtom, { type: 'RESTORE', entries: left.map(entryOf) });
          }
        })
        .catch(journalError)
        .finally(() => {
          if (disposed || recovered) return;
          recovered = true;
          tick();
        });
    takeUp();

    /** Once the tab is gone, takes up what it left and looks again. */
    const watchTab = (tabId: string) => {
      if (watched.has(tabId)) return;
      const controller = new AbortController();
      watched.set(tabId, controller);
      tabGone(tabId, controller.signal)
        .then(() => {
          watched.delete(tabId);
          if (disposed) return;
          tookUpLeftAt = Date.now();
          takeUp().finally(recheck);
        })
        .catch(() => {
          watched.delete(tabId);
        });
    };
    const stopHearing = onSubmissionsAnnounced(account, recheck);
    // A tab that closed meanwhile left its messages to the others.
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      takeUp().finally(recheck);
    };
    document.addEventListener('visibilitychange', onVisible);

    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (goesAsAgreed()) return;
      // An update's reload takes the files that wait to be sent along.
      if (!inHand() && (reloadStage() || !anyFilesWaiting(store))) return;
      event.preventDefault();
      // Older browsers ask only when this is set.
      // eslint-disable-next-line no-param-reassign
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      disposed = true;
      stopped.abort();
      unsubEntries();
      stopHearing();
      watched.forEach((controller) => controller.abort());
      if (recheckTimer !== undefined) clearInterval(recheckTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('beforeunload', onBeforeUnload);
      noteSendsInHand(account, false);
      if (reported) setSendsInHand(someSendsInHand());
      stopAnsweringInHand();
      // Client swap, logout or unmount: entries stay written down for the
      // session, which takes them up at its next start; the account's
      // removal deletes them.
      Array.from(known.keys()).forEach(release);
      Array.from(directs.values()).forEach((progress) => {
        command('media.cancelUpload', { progress }).catch(() => undefined);
      });
      // The client gives way to the screen of a session the homeserver
      // refused, which may come back: what only this tab holds is kept for
      // it. What is written down comes back from the journal.
      if (shownRefused(accounts.get(account), signIn)) {
        parkEntries(
          account,
          signIn,
          store.get(outboxAtom).filter((entry) => entry.journal !== 'written')
        );
      }
      store.set(outboxAtom, { type: 'CLEAR' });
      // Another tab showing the account takes up what is left, unless this
      // one shows it again; once the last journal writes are done.
      working.set(account, (working.get(account) ?? 1) - 1);
      Promise.all(Array.from(writes.values()))
        .then(() => releaseJournalRecords(account, () => (working.get(account) ?? 0) > 0))
        .then(() => announceSubmissions(account))
        .catch(journalError);
    };
  }, [command, backend, accounts, account, deviceId, signIn, ownUserId, store, pushNotice]);

  return null;
}
