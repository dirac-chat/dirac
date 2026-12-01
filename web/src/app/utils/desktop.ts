import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isAndroid, isMacOS, mobileOrTablet } from './user-agent';
import type { DownloadSaveMode } from '../state/downloads';

export type DesktopSettings = {
  closeToTrayEnabled: boolean;
  traySupported: boolean;
  // HTTP/SOCKS5 proxy for all homeserver traffic (webview-level). Applied when
  // the webview is created, so proxyRestartRequired flips true after an edit
  // until the app restarts. proxySupported is false where the OS webview can't
  // proxy (macOS < 14).
  proxyUrl: string | null;
  // The proxy the webview was actually created with (launch-fixed). Native
  // plugin-http requests must use this one so all traffic rides the same proxy.
  activeProxyUrl: string | null;
  proxySupported: boolean;
  proxyRestartRequired: boolean;
  // Element Call kill switch: WebRTC connects directly and can reveal the real
  // IP even when the proxy is active, so proxy users can turn calls off
  // entirely. Enforced in createCallEmbed via areCallsDisabled().
  callsDisabled: boolean;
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
// downloads to the OS, so the SAF picker is the only way to save at all. macOS
// always does too: FileSaver detects WKWebView (no "Safari" in the UA) and tries
// a popup + data: URL navigation, which the shell never turns into a download,
// so the file silently goes nowhere. Other desktops do only in 'ask' mode — in
// 'default' mode they keep the silent FileSaver path (saves to the default
// download folder with no prompt). Plain browser builds always use FileSaver.
// Both shells register the dialog and fs plugins (see src-tauri/src/main.rs and
// lib.rs).
const shouldNativeSave = (mode: DownloadSaveMode): boolean => {
  if (!isTauriApp()) return false;
  if (isAndroid() || isMacOS()) return true;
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

export const setProxyUrl = async (url: string | null): Promise<DesktopSettings> =>
  invoke<DesktopSettings>('set_proxy_url', { url });

export const setCallsDisabled = async (disabled: boolean): Promise<DesktopSettings> =>
  invoke<DesktopSettings>('set_calls_disabled', { disabled });

export const restartApp = async (): Promise<void> => invoke('restart_app');

// --- Desktop settings store --------------------------------------------------
// Single source of truth for the desktop settings on the web side: one fetch
// (retried — it guards privacy enforcement) plus one process-lifetime event
// subscription feed a module-level snapshot. React reads it through
// useDesktopSettings (useSyncExternalStore); non-React code uses the
// synchronous helpers below. Command responses are deliberately NOT pushed in
// here: the Rust side emits desktop-settings-changed before every set_*
// command returns, so the event stream alone keeps updates ordered — applying
// responses too would let a stale in-flight response overwrite a newer event.

let desktopSettings: DesktopSettings | undefined;
const desktopSettingsListeners = new Set<() => void>();

const applyDesktopSettingsSnapshot = (settings: DesktopSettings): void => {
  desktopSettings = settings;
  desktopSettingsListeners.forEach((listener) => listener());
};

const SETTINGS_FETCH_RETRIES = 5;
const SETTINGS_FETCH_RETRY_DELAY_MS = 500;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const fetchDesktopSettingsWithRetry = async (): Promise<DesktopSettings> => {
  let lastError: unknown;
  for (let attempt = 0; attempt < SETTINGS_FETCH_RETRIES; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await getDesktopSettings();
    } catch (err) {
      lastError = err;
      // eslint-disable-next-line no-await-in-loop
      await delay(SETTINGS_FETCH_RETRY_DELAY_MS * 2 ** attempt);
    }
  }
  throw lastError;
};

let desktopSettingsPromise: Promise<DesktopSettings> | undefined;

// Resolves with the settings the app was launched with. Rejects only after
// all retries fail; the failure is not cached, so a later caller retries
// instead of pinning the error for the process lifetime.
const whenDesktopSettings = (): Promise<DesktopSettings> => {
  if (!desktopSettingsPromise) {
    desktopSettingsPromise = fetchDesktopSettingsWithRetry().then((settings) => {
      // An event may have delivered fresher settings while the fetch ran.
      if (desktopSettings === undefined) applyDesktopSettingsSnapshot(settings);
      return settings;
    });
    desktopSettingsPromise.catch(() => {
      desktopSettingsPromise = undefined;
    });
  }
  return desktopSettingsPromise;
};

// The desktop commands are only registered in the desktop shell (main.rs) —
// Android is a Tauri app without them, so warming there would just retry into
// a wall. Guards that fail closed below must use the same gate.
const inDesktopShell = typeof window !== 'undefined' && isDesktopApp();

if (inDesktopShell) {
  whenDesktopSettings().catch((err) => {
    console.error('failed to load desktop settings:', err);
  });
  // Process-lifetime subscription, intentionally never unlistened: the
  // snapshot must stay fresh for as long as the app runs so the synchronous
  // guards below answer correctly.
  listen<DesktopSettings>(desktopSettingsChangedEvent, (event) => {
    applyDesktopSettingsSnapshot(event.payload);
  }).catch((err) => {
    console.error('failed to subscribe to desktop settings changes:', err);
  });
}

export const subscribeDesktopSettings = (listener: () => void): (() => void) => {
  desktopSettingsListeners.add(listener);
  return () => {
    desktopSettingsListeners.delete(listener);
  };
};

export const getDesktopSettingsSnapshot = (): DesktopSettings | undefined => desktopSettings;

// Fail closed: in the desktop shell, "settings not loaded yet (or failed to
// load)" must count as disabled — this is the kill switch that keeps WebRTC
// from leaking the real IP, and an unresolved fetch is not proof that calls
// are allowed. Outside the desktop shell there is no such setting.
export const areCallsDisabled = (): boolean => {
  if (!inDesktopShell) return false;
  return desktopSettings === undefined || desktopSettings.callsDisabled;
};

// The proxy the app was launched with, or null when none is configured.
// Launch-fixed (proxy edits only apply after a restart). REJECTS when the
// settings cannot be loaded — callers doing native HTTP must fail closed and
// surface the error, never assume "no proxy".
export const getActiveProxyUrl = (): Promise<string | null> => {
  if (!inDesktopShell) return Promise.resolve(null);
  if (desktopSettings) return Promise.resolve(desktopSettings.activeProxyUrl ?? null);
  return whenDesktopSettings().then((settings) => settings.activeProxyUrl ?? null);
};

let tauriFetchPromise: Promise<typeof fetch> | undefined;

// plugin-http's fetch with the launch proxy baked in. Every native (non-webview)
// HTTP request must go through this instead of importing plugin-http directly —
// the webview-level proxy does not cover the native client, so a direct import
// would silently bypass a configured proxy and leak the user's IP.
export const getTauriFetch = (): Promise<typeof fetch> => {
  if (!tauriFetchPromise) {
    tauriFetchPromise = Promise.all([import('@tauri-apps/plugin-http'), getActiveProxyUrl()]).then(
      ([{ fetch: tauriFetch }, proxyUrl]) => {
        if (!proxyUrl) return tauriFetch as unknown as typeof fetch;
        const proxiedFetch: typeof tauriFetch = (input, init) =>
          tauriFetch(input, { ...init, proxy: { all: proxyUrl } });
        return proxiedFetch as unknown as typeof fetch;
      }
    );
    tauriFetchPromise.catch(() => {
      // Fail closed but not forever: the request that hit the failure errors
      // out (it is never sent unproxied), and the next caller retries.
      tauriFetchPromise = undefined;
    });
  }
  return tauriFetchPromise;
};
