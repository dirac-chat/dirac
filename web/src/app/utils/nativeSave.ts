import { Channel, invoke } from '@tauri-apps/api/core';
import { discardNative, stageNative } from '../../backend/tauriTransport';

/**
 * Saving files in the desktop and mobile apps. The page names what to save
 * and asks for a place, never a path: the backend (`backend/host-tauri`,
 * `save.rs`) downloads an attachment to disk itself, opens the system's Save
 * dialog and writes where the user picked, or into the download folder.
 */

const PLUGIN = 'plugin:dirac-host-tauri';

/**
 * Where a file goes: where the user picks in the Save dialog, or into the
 * download folder. The dialog opens on Android and macOS either way.
 */
export type NativeDestination = 'ask' | 'downloads';

/** `dismissed` when the user closed the Save dialog. */
export type NativeSaved = 'saved' | 'dismissed';

export type NativeProgress = {
  received: number;
  total?: number | null;
};

export type NativeDownloaded = {
  size: number;
  /** For pictures, sound and video, what the file is. */
  contentType?: string | null;
  /**
   * The user closed the Save dialog that a linked picture over plain http
   * opens before its download: nothing was downloaded.
   */
  dismissed?: boolean;
};

/**
 * Makes a handle to download the attachment at `src` with, an address of the
 * apps' media scheme (decrypted when it is an encrypted one). `size` is the
 * size the event gives, which the file must have. The handle serves one
 * download and save, from this page only.
 */
export const nativeBeginDownload = (src: string, size?: number): Promise<string> =>
  invoke<string>(`${PLUGIN}|begin_download`, { src, size: size ?? null });

/**
 * Downloads the attachment of `handle` into the app's cache, to be saved with
 * {@link nativeSaveDownload}.
 */
export const nativeDownload = (
  handle: string,
  onProgress: (progress: NativeProgress) => void
): Promise<NativeDownloaded> => {
  const progress = new Channel<NativeProgress>();
  progress.onmessage = onProgress;
  return invoke<NativeDownloaded>(`${PLUGIN}|download`, { id: handle, progress });
};

/** Saves the finished download of `handle` as `name`. */
export const nativeSaveDownload = (
  handle: string,
  name: string,
  destination: NativeDestination
): Promise<NativeSaved> => invoke<NativeSaved>(`${PLUGIN}|save`, { id: handle, name, destination });

/**
 * Stops what `handle` is doing (downloading, waiting or saving) and drops what
 * it downloaded.
 */
export const nativeCancelSave = (handle: string): Promise<void> =>
  invoke<void>(`${PLUGIN}|cancel_save`, { id: handle });

/**
 * Saves the file staged or reserved under `id` as `name`, and drops it. A
 * `secret` (a recovery key, exported keys) is saved readable by the user
 * alone on Linux and macOS; on Windows, and through Android's document
 * picker, it takes the access of the place it is saved in.
 */
const saveStaged = (
  id: string,
  name: string,
  destination: NativeDestination,
  secret: boolean
): Promise<NativeSaved> =>
  invoke<NativeSaved>(`${PLUGIN}|save`, { staged: id, name, destination, secret });

/**
 * Saves bytes the page holds (a picture it shows, a recovery key) as `name`.
 */
export const nativeSaveBytes = async (
  data: Blob,
  name: string,
  destination: NativeDestination,
  secret = false
): Promise<NativeSaved> => {
  const staged = await stageNative(data);
  try {
    return await saveStaged(staged.id, name, destination, secret);
  } finally {
    // Gone once the save took it; dropped if it was refused before.
    discardNative(staged);
  }
};

/**
 * Saves what the backend makes for the user (a key export) without the page
 * ever holding it: `make` hands the backend a file the app reserved for this
 * page, which the backend fills, and which is then saved as `name`, readable
 * by the user alone on Linux and macOS. The reserved file goes with the save, and with a reload
 * or the window's end.
 */
export const nativeSaveMade = async (
  make: (file: { id: string }) => Promise<unknown>,
  name: string
): Promise<NativeSaved> => {
  const file = await invoke<{ id: string }>(`${PLUGIN}|reserve_file`);
  try {
    await make(file);
    return await saveStaged(file.id, name, 'ask', true);
  } finally {
    // What the backend made goes with the save, or with its failure.
    discardNative(file);
  }
};
