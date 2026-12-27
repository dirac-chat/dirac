import { has } from '../host/ways';
import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { HostFile } from '../../backend/hostFile';
import { nativeMediaBase } from './media/mediaClient';
import { readInTurn } from './readInTurn';

// Bridge to the vendored `tauri-plugin-sharetarget` (Android only). The native
// side queues incoming ACTION_SEND(_MULTIPLE) intents and fires a payload-less
// `share-available` nudge; we drain the queue with `pop_share_queue`. Each
// shared stream comes with an ID: `copy_share` copies it into the app's cache,
// the backend serves the copy for the page to show (`<base>/share/<ID>`), and
// sending it hands the backend the copy itself. The page never holds a shared
// file's bytes ([HostFile]).

/** A single shared stream (file/media), named by the ID the native side gave it. */
export type ShareItem = {
  id: string;
  name?: string | null;
  mime?: string | null;
};

/** A shared file the app did not take, and why, in words for the user. */
export type RefusedItem = {
  name: string;
  reason: string;
};

/** One received share intent. */
export type SharePayload = {
  text?: string | null;
  contentType?: string | null;
  /** Native enqueue time (epoch ms); used to expire stale/abandoned shares. */
  receivedAt?: number | null;
  items: ShareItem[];
  /** The shared files the app refused to read (its own files, for one). */
  refused?: RefusedItem[] | null;
};

type ShareQueueResponse = {
  shares: SharePayload[];
};

/**
 * Drain every share intent received since the last call (including the
 * cold-start launch intent), oldest first. Draining clears the native queue.
 */
export const popShareQueue = async (): Promise<SharePayload[]> => {
  if (!has('shareTarget')) return [];
  const res = await invoke<ShareQueueResponse>('plugin:sharetarget|pop_share_queue');
  return res?.shares ?? [];
};

/** Subscribe to the `share-available` nudge. Resolves to an unregister fn. */
export const listenShareAvailable = async (callback: () => void): Promise<() => void> => {
  if (!has('shareTarget')) return () => undefined;
  const listener: PluginListener = await addPluginListener('sharetarget', 'share-available', () =>
    callback()
  );
  return () => {
    // Refused, the listener stays registered: harmless, as a drain for an
    // account no longer on screen does nothing. Only logged.
    listener.unregister().catch((err) => {
      // eslint-disable-next-line no-console
      console.warn('[sharetarget] could not remove the listener', err);
    });
  };
};

// Copying a content:// stream goes through another app's ContentProvider,
// which can stall indefinitely (dead/slow provider). The share target ends a
// copy after 30 seconds and removes what it wrote; the page waits a little
// longer, so that it never gives up on a copy that is still being written.
const READ_TIMEOUT_MS = 35_000;

const withTimeout = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      window.setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]);

const fallbackNameForMime = (mime?: string | null): string => {
  if (mime?.startsWith('image/')) return `image.${mime.split('/')[1] || 'bin'}`;
  if (mime?.startsWith('video/')) return `video.${mime.split('/')[1] || 'bin'}`;
  if (mime?.startsWith('audio/')) return `audio.${mime.split('/')[1] || 'bin'}`;
  return 'shared-file';
};

/** A copy in the app's cache as the page knows it. */
export type SharedCopy = { id: string; name: string; type: string; size: number };

/** The `File` that stands for a copy, unless the app shows none here. */
export const sharedCopyFile = ({ id, name, type, size }: SharedCopy): HostFile | undefined => {
  const base = nativeMediaBase();
  if (!base) return undefined;
  return new HostFile(id, `${base}share/${encodeURIComponent(id)}`, name, type, size);
};

/**
 * Copy a shared stream into the app's cache, and answer with a `File` that
 * stands for the copy, ready to feed cinny's normal attachment-upload
 * pipeline. The page holds none of its bytes: it shows it from the address
 * the backend serves the copy at, and sending it hands the backend the copy.
 */
export const readSharedFile = async (item: ShareItem): Promise<File> => {
  const { size } = await withTimeout(
    invoke<{ size: number }>('plugin:sharetarget|copy_share', { payload: { id: item.id } }),
    READ_TIMEOUT_MS,
    'copy share'
  );
  const type = item.mime ?? 'application/octet-stream';
  const name = item.name || fallbackNameForMime(item.mime);
  const file = sharedCopyFile({ id: item.id, name, type, size });
  if (!file) throw new Error('the app shows no shared files here');
  return file;
};

/** What the user is told of a file that could not be read: what the share target said. */
export const refusalReason = (error: unknown): string => {
  const said = (error instanceof Error ? error.message : String(error ?? '')).trim();
  if (/timed out/.test(said)) return 'the other app took too long to send the file';
  return said || 'it could not be read';
};

/** What was read of a share, and what was not, with the reason. */
export type ReadShare = {
  files: File[];
  refused: RefusedItem[];
};

/**
 * Read every stream in a payload, one after another. The share target copies
 * one stream at a time and gives each copy its deadline from the call, so
 * asking for all at once would run the later ones out of time while they
 * wait. Every file that is not read is named with the reason, along with
 * those the share target refused at once.
 */
export const readSharedFiles = async (
  payload: SharePayload,
  read: (item: ShareItem) => Promise<File> = readSharedFile
): Promise<ReadShare> => {
  const refused: RefusedItem[] = [...(payload.refused ?? [])];
  const files = await readInTurn(payload.items, read, (item, err) => {
    // eslint-disable-next-line no-console
    console.warn('[sharetarget] could not read shared file', item.id, err);
    refused.push({
      name: item.name || fallbackNameForMime(item.mime),
      reason: refusalReason(err),
    });
  });
  return { files, refused };
};
