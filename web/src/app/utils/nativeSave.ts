import { Channel, invoke } from '@tauri-apps/api/core';
import { stageNative } from '../../backend/tauriTransport';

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
};

/**
 * Downloads the attachment at `src`, an address of the apps' media scheme
 * (decrypting when it is an encrypted one), into the app's cache, to be
 * saved with {@link nativeSaveDownload} under the same `id`.
 */
export const nativeDownload = (
  id: string,
  src: string,
  onProgress: (progress: NativeProgress) => void
): Promise<NativeDownloaded> => {
  const progress = new Channel<NativeProgress>();
  progress.onmessage = onProgress;
  return invoke<NativeDownloaded>(`${PLUGIN}|download`, { id, src, progress });
};

/** Saves the finished download `id` as `name`. */
export const nativeSaveDownload = (
  id: string,
  name: string,
  destination: NativeDestination
): Promise<NativeSaved> => invoke<NativeSaved>(`${PLUGIN}|save`, { id, name, destination });

/** Stops the download `id`, or drops it when it waits to be saved. */
export const nativeCancelSave = (id: string): Promise<void> =>
  invoke<void>(`${PLUGIN}|cancel_save`, { id });

/** Saves bytes the page holds (a key export, a picture it shows) as `name`. */
export const nativeSaveBytes = async (
  data: Blob,
  name: string,
  destination: NativeDestination
): Promise<NativeSaved> => {
  const { id } = await stageNative(data);
  return invoke<NativeSaved>(`${PLUGIN}|save`, { staged: id, name, destination });
};
