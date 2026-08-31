import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import { isTauriApp } from './desktop';
import { isAndroid } from './user-agent';

// Bridge to the vendored `tauri-plugin-sharetarget` (Android only). The native
// side queues incoming ACTION_SEND(_MULTIPLE) intents and fires a payload-less
// `share-available` nudge; we drain the queue with `pop_share_queue`. The
// shared file bytes live behind `content://` URIs which we read via
// `@tauri-apps/plugin-fs`.

/** A single shared stream (file/media), referenced by a content:// URI. */
export type ShareItem = {
  uri: string;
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
export const listenShareAvailable = async (
  callback: () => void
): Promise<() => void> => {
  if (!isShareTargetAvailable()) return () => undefined;
  const listener: PluginListener = await addPluginListener(
    'sharetarget',
    'share-available',
    () => callback()
  );
  return () => listener.unregister();
};

// Reading a content:// stream goes through another app's ContentProvider,
// which can stall indefinitely (dead/slow provider). Bound each read so one
// bad stream degrades to a dropped attachment instead of a share that never
// surfaces.
const READ_TIMEOUT_MS = 30_000;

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
 * Read a shared stream's bytes (over the content:// URI) into a `File`, ready
 * to feed cinny's normal attachment-upload pipeline.
 */
export const readSharedFile = async (item: ShareItem): Promise<File> => {
  const { readFile } = await import('@tauri-apps/plugin-fs');
  const bytes = await withTimeout(readFile(item.uri), READ_TIMEOUT_MS, `read ${item.uri}`);
  const type = item.mime ?? 'application/octet-stream';
  const name = item.name || fallbackNameForMime(item.mime);
  // Copy into a fresh ArrayBuffer so the File owns its bytes.
  return new File([new Uint8Array(bytes)], name, { type });
};

/** Read every stream in a payload, dropping any that fail to read. */
export const readSharedFiles = async (payload: SharePayload): Promise<File[]> => {
  const results = await Promise.allSettled(payload.items.map((item) => readSharedFile(item)));
  return results
    .filter((r): r is PromiseFulfilledResult<File> => r.status === 'fulfilled')
    .map((r) => r.value);
};
