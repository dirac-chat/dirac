import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isAndroid, mobileOrTablet } from './user-agent';
import type { DownloadSaveMode } from '../state/downloads';

export type DesktopSettings = {
  closeToTrayEnabled: boolean;
  traySupported: boolean;
};

type TauriWindow = Window & {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: unknown;
};

const desktopSettingsChangedEvent = 'desktop-settings-changed';
type ExternalUrlConfirmationHandler = (url: URL) => Promise<boolean>;

// Running inside the Tauri shell at all — desktop OR mobile (Android). Tauri
// injects its internals on every platform, so this is true on phones too. Use
// this for anything that should behave the same in any native build, e.g.
// opening external links through the OS rather than navigating the webview.
export const isTauriApp = (): boolean => {
  const tauriWindow = window as TauriWindow;
  return isTauri() || !!tauriWindow.__TAURI__ || !!tauriWindow.__TAURI_INTERNALS__;
};

// The Tauri *desktop* shell specifically. Mobile is a Tauri app but not desktop,
// so desktop-only surfaces (the "Desktop" settings section, the external-link
// confirmation modal) must gate on this — not isTauriApp(), which is also true
// on Android.
export const isDesktopApp = (): boolean => isTauriApp() && !mobileOrTablet();

let openerModulePromise: Promise<typeof import('@tauri-apps/plugin-opener')> | undefined;
let externalUrlConfirmationHandler: ExternalUrlConfirmationHandler | undefined;

const loadOpener = () => {
  if (!openerModulePromise) {
    openerModulePromise = import('@tauri-apps/plugin-opener');
  }

  return openerModulePromise;
};

let dialogModulePromise: Promise<typeof import('@tauri-apps/plugin-dialog')> | undefined;
let fsModulePromise: Promise<typeof import('@tauri-apps/plugin-fs')> | undefined;

const loadDialog = () => {
  if (!dialogModulePromise) {
    dialogModulePromise = import('@tauri-apps/plugin-dialog');
  }

  return dialogModulePromise;
};

const loadFs = () => {
  if (!fsModulePromise) {
    fsModulePromise = import('@tauri-apps/plugin-fs');
  }

  return fsModulePromise;
};

// When to route through the native Save As dialog + fs plugin instead of the
// browser FileSaver path. Android always does: its WebView never hands blob:
// downloads to the OS, so the SAF picker is the only way to save at all. Desktop
// does only in 'ask' mode — in 'default' mode it keeps the silent FileSaver path
// (saves to the default download folder with no prompt). Plain browser builds
// always use FileSaver. Both shells register the dialog and fs plugins (see
// src-tauri/src/main.rs and lib.rs).
const shouldNativeSave = (mode: DownloadSaveMode): boolean => {
  if (!isTauriApp()) return false;
  if (isAndroid()) return true;
  return mode === 'ask';
};

const toBytes = async (data: Blob | string): Promise<Uint8Array> => {
  const blob = typeof data === 'string' ? await (await fetch(data)).blob() : data;
  return new Uint8Array(await blob.arrayBuffer());
};

/**
 * Save a file to disk as a real OS download.
 *
 * The Android WebView never hands blob:/`download`-attribute links to the OS,
 * so the usual FileSaver path silently does nothing there. In the Android shell
 * we instead ask the OS for a destination through the Storage Access Framework
 * (dialog.save) and write the bytes via the fs plugin. Everywhere else (the
 * desktop shell and the browser) we fall back to FileSaver, which already works.
 *
 * `data` may be a Blob or an object/blob: URL. Resolves once written, or when
 * the user cancels the OS picker. Never rejects — a native-path failure falls
 * back to FileSaver so the user still gets a download attempt.
 *
 * Returns whether the file was actually written. `false` means the user
 * dismissed the native Save As picker (so callers can treat it as a cancel).
 */
export type SaveFileOptions = {
  mode?: DownloadSaveMode;
};

export const saveFile = async (
  data: Blob | string,
  filename: string,
  options: SaveFileOptions = {}
): Promise<boolean> => {
  // Default silent so non-download callers (recovery key, key backup, PDF export)
  // keep their existing behavior; the media-download hook passes the user's
  // chosen mode explicitly. Android always uses the SAF picker regardless.
  const { mode = 'default' } = options;
  if (shouldNativeSave(mode)) {
    try {
      const { save } = await loadDialog();
      const destination = await save({ defaultPath: filename });
      if (!destination) return false; // user dismissed the picker
      const bytes = await toBytes(data);
      const { writeFile } = await loadFs();
      await writeFile(destination, bytes);
      return true;
    } catch {
      // Fall through to the browser saver if the native path is unavailable.
    }
  }

  const FileSaver = (await import('file-saver')).default;
  FileSaver.saveAs(data, filename);
  return true;
};

const performExternalUrlOpen = async (normalizedUrl: URL): Promise<void> => {
  // Use the OS opener in any native build (desktop and Android) so links leave
  // the in-app webview; only a real browser falls through to window.open.
  if (isTauriApp()) {
    try {
      const { openUrl } = await loadOpener();
      await openUrl(normalizedUrl);
      return;
    } catch {
      // Fall back to browser behavior when opener is unavailable.
    }
  }

  window.open(normalizedUrl.toString(), '_blank', 'noopener,noreferrer');
};

export const setExternalUrlConfirmationHandler = (
  handler: ExternalUrlConfirmationHandler | undefined
): (() => void) => {
  externalUrlConfirmationHandler = handler;

  return () => {
    if (externalUrlConfirmationHandler === handler) {
      externalUrlConfirmationHandler = undefined;
    }
  };
};

export const openExternalUrl = async (url: string | URL): Promise<void> => {
  const normalizedUrl = url instanceof URL ? url : new URL(url);

  if (externalUrlConfirmationHandler) {
    const confirmed = await externalUrlConfirmationHandler(normalizedUrl);
    if (!confirmed) return;
  }

  await performExternalUrlOpen(normalizedUrl);
};

// Reflect unread/ping state on the OS taskbar, dock, or tray — the desktop
// counterpart of the favicon dot the browser build shows in the tab. No-op in a
// plain browser and on Android, which have no taskbar badge to drive. Best
// effort: a badge failure must never disrupt the app, so errors are swallowed.
export const setUnreadBadge = async (unread: boolean, ping: number): Promise<void> => {
  if (!isDesktopApp()) return;
  try {
    await invoke('set_unread_badge', { unread, ping });
  } catch {
    // Badge support is platform-dependent; ignore when unavailable.
  }
};

export const getDesktopSettings = async (): Promise<DesktopSettings> =>
  invoke<DesktopSettings>('get_desktop_settings');

export const setCloseToTrayEnabled = async (enabled: boolean): Promise<DesktopSettings> =>
  invoke<DesktopSettings>('set_close_to_tray_enabled', { enabled });

export const listenDesktopSettings = (
  callback: (settings: DesktopSettings) => void
): Promise<UnlistenFn> =>
  listen<DesktopSettings>(desktopSettingsChangedEvent, (event) => {
    callback(event.payload);
  });
