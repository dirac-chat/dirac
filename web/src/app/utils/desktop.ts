import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type DesktopSettings = {
  closeToTrayEnabled: boolean;
  traySupported: boolean;
};

type TauriWindow = Window & {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: unknown;
};

const desktopSettingsChangedEvent = 'desktop-settings-changed';

export const isDesktopApp = (): boolean => {
  const tauriWindow = window as TauriWindow;
  return !!tauriWindow.__TAURI__ || !!tauriWindow.__TAURI_INTERNALS__;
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
