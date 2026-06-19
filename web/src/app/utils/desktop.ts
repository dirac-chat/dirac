import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { mobileOrTablet } from './user-agent';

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
