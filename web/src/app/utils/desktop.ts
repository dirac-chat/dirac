import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isAndroid, mobileOrTablet } from './user-agent';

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

// Native saving only fully works in the Android shell, where both the dialog
// and fs plugins are registered (see src-tauri/src/lib.rs). The desktop shell
// registers dialog but not fs, so routing it here would pop a save dialog and
// then fail to write — keep desktop (and the browser) on the FileSaver path.
const canNativeSave = (): boolean => isTauriApp() && isAndroid();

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
 */
export const saveFile = async (data: Blob | string, filename: string): Promise<void> => {
  if (canNativeSave()) {
    try {
      const { save } = await loadDialog();
      const destination = await save({ defaultPath: filename });
      if (!destination) return; // user dismissed the picker
      const bytes = await toBytes(data);
      const { writeFile } = await loadFs();
      await writeFile(destination, bytes);
      return;
    } catch {
      // Fall through to the browser saver if the native path is unavailable.
    }
  }

  const FileSaver = (await import('file-saver')).default;
  FileSaver.saveAs(data, filename);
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
