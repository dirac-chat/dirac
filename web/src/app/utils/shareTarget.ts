import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';
import { isAndroid } from './user-agent';
import { markSharedCopy } from '../../backend/tauriTransport';
import { readInTurn } from './readInTurn';

// Bridge to the vendored `tauri-plugin-sharetarget` (Android only). The native
// side queues incoming ACTION_SEND(_MULTIPLE) intents and fires a payload-less
// `share-available` nudge; we drain the queue with `pop_share_queue`. Each
// shared stream comes with an ID: `copy_share` copies it into the app's cache,
// the backend's `shared_file` gives the page its bytes for the composer, and
// sending it hands the backend the copy itself.

/** A single shared stream (file/media), named by the ID the native side gave it. */
export type ShareItem = {
  id: string;
  name?: string | null;
  mime?: string | null;
};

/** One received share intent. */
export type SharePayload = {
  text?: string | null;
  contentType?: string | null;
  /** Native enqueue time (epoch ms); used to expire stale/abandoned shares. */
  receivedAt?: number | null;
  items: ShareItem[];
  /** How many shared files the app refused to read (its own files, for one). */
  refused?: number | null;
};

type ShareQueueResponse = {
  shares: SharePayload[];
};

/** True only inside the Android Tauri shell, where share intents exist. */
export const isShareTargetAvailable = (): boolean => isTauriApp() && isAndroid();

/**
 * Drain every share intent received since the last call (including the
 * cold-start launch intent), oldest first. Draining clears the native queue.
 */
export const popShareQueue = async (): Promise<SharePayload[]> => {
  if (!isShareTargetAvailable()) return [];
  const res = await invoke<ShareQueueResponse>('plugin:sharetarget|pop_share_queue');
  return res?.shares ?? [];
};

/** Subscribe to the `share-available` nudge. Resolves to an unregister fn. */
export const listenShareAvailable = async (callback: () => void): Promise<() => void> => {
  if (!isShareTargetAvailable()) return () => undefined;
  const listener: PluginListener = await addPluginListener('sharetarget', 'share-available', () =>
    callback()
  );
  return () => listener.unregister();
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

/**
 * Copy a shared stream into the app's cache and read it into a `File`, ready
 * to feed cinny's normal attachment-upload pipeline. Sending the file hands
 * the backend the copy rather than these bytes.
 */
export const readSharedFile = async (item: ShareItem): Promise<File> => {
  await withTimeout(
    invoke('plugin:sharetarget|copy_share', { payload: { id: item.id } }),
    READ_TIMEOUT_MS,
    `copy share ${item.id}`
  );
  const bytes = await invoke<ArrayBuffer>('plugin:dirac-host-tauri|shared_file', {
    share: item.id,
  });
  const type = item.mime ?? 'application/octet-stream';
  const name = item.name || fallbackNameForMime(item.mime);
  const file = new File([bytes], name, { type });
  markSharedCopy(file, item.id);
  return file;
};

/**
 * Read every stream in a payload, one after another, dropping any that fail
 * to read. The share target copies one stream at a time and gives each copy
 * its deadline from the call, so asking for all at once would run the later
 * ones out of time while they wait.
 */
export const readSharedFiles = (payload: SharePayload): Promise<File[]> =>
  readInTurn(payload.items, readSharedFile, (item, err) => {
    // eslint-disable-next-line no-console
    console.warn('[sharetarget] could not read shared file', item.id, err);
  });
