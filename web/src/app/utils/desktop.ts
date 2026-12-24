import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { receivedBlob } from './media/receivedMedia';
import {
  appAnswers,
  appCommand,
  appListen,
  isDesktopApp,
  isTauriApp,
  onAppEventsMissed,
  viewName,
} from '../host/ways';
import { NativeDestination, nativeSaveBytes } from './nativeSave';
import type { DownloadSaveMode } from '../state/downloads';
import { followHold } from './updateHold';
import type { RingRef } from '../../backend/protocol.gen';
import { ownerCallMode } from '../../backend/serverHost';
import { isIOS } from './user-agent';
import { flushPageStorage } from '../../backend/pageStorage';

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

const desktopSettingsChangedEvent = 'desktop-settings-changed';
type ExternalUrlConfirmationHandler = (url: URL, otherAddress: boolean) => Promise<boolean>;

// Which window this page is: `app/host/ways.ts` answers it.
export { isTauriApp, isDesktopApp };

let openerModulePromise: Promise<typeof import('@tauri-apps/plugin-opener')> | undefined;
let externalUrlConfirmationHandler: ExternalUrlConfirmationHandler | undefined;
/** Whether it is asked about every link, or only about one that reads as another address. */
let asksForEveryLink = true;

const loadOpener = () => {
  if (!openerModulePromise) {
    openerModulePromise = import('@tauri-apps/plugin-opener');
  }

  return openerModulePromise;
};

const toBlob = async (data: Blob | string): Promise<Blob> =>
  typeof data === 'string' ? (await fetch(data)).blob() : data;

/**
 * Where the apps save a file in `mode`: the Save dialog in 'ask' mode, the
 * download folder in 'default' mode. The backend opens the dialog either
 * way on Android, whose WebView never hands blob: downloads to the OS (the
 * system picker is the only way to save at all), and on macOS, where
 * FileSaver's popup and data: URL navigation in WKWebView never turn into a
 * download.
 */
export const nativeDestinationFor = (mode: DownloadSaveMode): NativeDestination =>
  mode === 'ask' ? 'ask' : 'downloads';

/**
 * Save a file to disk as a real OS download.
 *
 * In the desktop and mobile apps the bytes go to the backend, which writes
 * them where the user picks in the system's Save dialog, or into the download
 * folder (see `nativeSave.ts`); the page never writes files itself. In a
 * browser FileSaver hands them to the browser's own download.
 *
 * `data` may be a Blob or an object/blob: URL. Resolves once written, or when
 * the user cancels the OS picker, with whether the file was written: `false`
 * means the user dismissed the Save dialog, which callers treat as a cancel.
 * Rejects with a `SaveFailedError` when the apps could not write the file, so
 * the caller can tell the user and let them try again.
 */
export type SaveFileOptions = {
  mode?: DownloadSaveMode;
  /**
   * A secret (a recovery key, exported keys): saved readable by the user
   * alone on Linux and macOS. On Windows, and through Android's document
   * picker, it takes the access of the place it is saved in.
   */
  secret?: boolean;
};

/** Saving a file failed; its message says so in words for the user. */
export class SaveFailedError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause ?? '');
    super(reason ? `The file was not saved: ${reason}` : 'The file was not saved.');
    this.name = 'SaveFailedError';
  }
}

export const saveFile = async (
  data: Blob | string,
  filename: string,
  options: SaveFileOptions = {}
): Promise<boolean> => {
  // Default silent so non-download callers (recovery key, key backup, PDF export)
  // keep their existing behavior; the media-download hook passes the user's
  // chosen mode explicitly.
  const { mode = 'default', secret = false } = options;
  if (isTauriApp()) {
    try {
      const saved = await nativeSaveBytes(
        await toBlob(data),
        filename,
        nativeDestinationFor(mode),
        secret
      );
      return saved === 'saved';
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('saving a file failed:', error);
      throw new SaveFailedError(error);
    }
  }

  const blob = receivedBlob(await toBlob(data), 'download');
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.rel = 'noopener';
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 40_000);
  return true;
};

const performExternalUrlOpen = async (normalizedUrl: URL): Promise<void> => {
  // Use the OS opener in any native build (desktop and Android) so links leave
  // the in-app webview; only a real browser falls through to window.open.
  if (isTauriApp()) {
    let failure: unknown;
    try {
      const { openUrl } = await loadOpener();
      await openUrl(normalizedUrl);
      return;
    } catch (error) {
      failure = error;
    }
    // The webview's own handling, when the opener is unavailable. A window
    // it does not open means the link did not open at all.
    const page = window.open(normalizedUrl.toString(), '_blank');
    if (!page) throw failure instanceof Error ? failure : new Error(String(failure));
    page.opener = null;
    return;
  }

  // With noopener, window.open returns nothing even when the page opened, so
  // a browser's own refusal cannot be told here.
  window.open(normalizedUrl.toString(), '_blank', 'noopener,noreferrer');
};

export const setExternalUrlConfirmationHandler = (
  handler: ExternalUrlConfirmationHandler | undefined,
  everyLink = true
): (() => void) => {
  externalUrlConfirmationHandler = handler;
  asksForEveryLink = everyLink;

  return () => {
    if (externalUrlConfirmationHandler === handler) {
      externalUrlConfirmationHandler = undefined;
    }
  };
};

/**
 * Opens a link outside the app, after the user confirmed it where the app
 * asks. Resolves to false when the user declined; fails when it could not
 * be opened.
 */
/**
 * Whether a click on a link to another site goes through the page
 * (`useDesktopExternalLinks`): in the apps always, since their webview would
 * otherwise go there itself and leave the app; in a browser while the user
 * wants to be asked first (Warn Before Opening Links, a setting of the app
 * its browser tabs share), so that a tab asks as the window does. Otherwise
 * the browser opens the link in a new tab, as the page asked it to.
 */
export const linksGoThroughPage = (): boolean =>
  isTauriApp() || (externalUrlConfirmationHandler !== undefined && asksForEveryLink);

/**
 * Whether a link clicked with a modifier key or the middle button goes
 * through the page: in the apps, whose webview would open a window of its
 * own without an address bar; a browser opens a tab of its own for it, as
 * the user asked it to.
 */
export const modifiedClicksGoThroughPage = (): boolean => isTauriApp();

/**
 * Hears the address the app's shell kept the window from going to
 * (`src-tauri/src/navigation.rs`); the returned function stops. A browser
 * keeps nothing from the page: it goes there, as the user asked.
 */
export const onNavigationRefused = (hear: (address: string) => void): (() => void) => {
  if (!isTauriApp()) return () => undefined;
  let disposed = false;
  let stop: () => void = () => undefined;
  listen<string>('navigation-refused', (event) => hear(event.payload)).then(
    (unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    },
    () => undefined
  );
  return () => {
    disposed = true;
    stop();
  };
};

/**
 * Whether a page of another site opens in the system's browser, which
 * cannot tell the page when the user is done there: in the apps. In a
 * browser it opens in a tab of the browser's own, which can.
 */
export const pagesOpenInSystemBrowser = (): boolean => isTauriApp();

/**
 * Whether another page of the client itself (`/licenses.html`) is shown in a
 * frame over this one: in the apps, whose window has no tabs, and where
 * leaving this page would end a call. A browser opens it in a tab, and no
 * page a browser is served may be framed (`web/public/_headers`).
 */
export const ownPagesOpenInFrame = (): boolean => isTauriApp();

/** `otherAddress`: the link reads as another address, and is always asked about. */
export const openExternalUrl = async (
  url: string | URL,
  otherAddress = false
): Promise<boolean> => {
  const normalizedUrl = url instanceof URL ? url : new URL(url);

  if (externalUrlConfirmationHandler && (asksForEveryLink || otherAddress)) {
    const confirmed = await externalUrlConfirmationHandler(normalizedUrl, otherAddress);
    if (!confirmed) return false;
  }

  await performExternalUrlOpen(normalizedUrl);
  return true;
};

/**
 * Opens an external page that is known only once an answer the click waits
 * for has come: in a browser, which lets a page open only while the click
 * lasts, a window opens at once and is sent to the page once it is known,
 * or closed when there is none; in the apps the page opens as
 * `openExternalUrl()` opens it. Call it in the click itself, before anything
 * is awaited.
 */
export const openExternalUrlOnceKnown = () => {
  const blank = isTauriApp() ? null : window.open('', '_blank');
  if (blank) blank.opener = null;
  return {
    open: async (url: string | URL): Promise<boolean> => {
      if (blank && !blank.closed) {
        blank.location.replace((url instanceof URL ? url : new URL(url)).toString());
        return true;
      }
      return openExternalUrl(url);
    },
    cancel: () => {
      blank?.close();
    },
  };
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

// Tells the desktop app whether quitting now would lose a message the web
// client is still preparing, so that it asks first. No-op elsewhere.
export const setSendsInHand = async (pending: boolean): Promise<void> => {
  if (!appAnswers()) return;
  try {
    await appCommand('set_sends_in_hand', { pending, view: viewName() });
  } catch {
    // An older shell without the command quits without asking.
  }
};

const updateInstallingEvent = 'update-installing';
/** Longer than a draft takes to be kept after its last key. */
const SETTLE_DRAFT_MS = 150;
const SETTLE_LIMIT_MS = 1_500;

export { followSendsInHand, isInstallingUpdate } from './updateHold';

/** The app installs an update (`true`), restarts, or goes on after all (`false`). */
export type RestartWord = boolean | 'restart';

const restartHearers = new Set<(word: RestartWord) => void>();

/** Hears that the desktop app is about to end to come back, in its window and its tabs. */
export const onAppRestart = (hear: (word: RestartWord) => void): (() => void) => {
  if (!appAnswers()) return () => undefined;
  restartHearers.add(hear);
  const unlisten = appListen<RestartWord>(updateInstallingEvent, hear);
  return () => {
    restartHearers.delete(hear);
    unlisten.then((stop) => stop()).catch(() => undefined);
  };
};

/**
 * The app is back, and the page goes on as it is: the app that said it would
 * end cannot say that this is over.
 */
export const appIsBack = () => restartHearers.forEach((hear) => hear(false));

/**
 * Follows the desktop app installing an update (see `followHold`): the app is
 * answered with whether a message would be lost, as the page knows it then.
 * A tab says that all along (`setSendsInHand`), and only stops taking
 * submissions. No-op elsewhere.
 */
export const followUpdateInstall = (onChange: (installing: boolean) => void): (() => void) => {
  if (!appAnswers()) return () => undefined;
  return followHold(
    {
      listen: (onHold) => onAppRestart((word) => onHold(!!word)),
      answer: (inHand) => {
        if (isDesktopApp()) invoke('update_install_blocked', { inHand }).catch(() => undefined);
      },
      // A draft is kept a moment after its last key (`LIVE_DRAFT_MS`), and
      // the page's writes reach the app later still; the app waits a few
      // seconds for the answer, so this one is bounded well within them.
      settle: () =>
        Promise.race([
          new Promise<void>((resolve) => {
            setTimeout(resolve, SETTLE_DRAFT_MS);
          }).then(flushPageStorage),
          new Promise<void>((resolve) => {
            setTimeout(resolve, SETTLE_LIMIT_MS);
          }),
        ]),
    },
    onChange
  );
};

export const getDesktopSettings = async (): Promise<DesktopSettings> =>
  appCommand<DesktopSettings>('get_desktop_settings');

export const setCloseToTrayEnabled = async (enabled: boolean): Promise<DesktopSettings> =>
  appCommand<DesktopSettings>('set_close_to_tray_enabled', { enabled });

export const setProxyUrl = async (url: string | null): Promise<DesktopSettings> =>
  appCommand<DesktopSettings>('set_proxy_url', { url });

export const setCallsDisabled = async (disabled: boolean): Promise<DesktopSettings> =>
  appCommand<DesktopSettings>('set_calls_disabled', { disabled });

/** Restarts the app; whether that would lose a message is asked in this view. */
export const restartApp = async (): Promise<void> =>
  appCommand('restart_app', { view: viewName() });

/**
 * What the desktop app's menu says of updates, and whether it can be chosen
 * now; and the update it knows of that the app does not run yet (`version`),
 * whether that one is downloading or installed for the next start, for the
 * tile at the top of the rail.
 */
export type UpdatesItem = {
  label: string;
  enabled: boolean;
  version?: string | null;
  downloading?: boolean;
  /** That update is installed, and runs once the app restarts. */
  restart?: boolean;
  /** The store that updates this copy of the app, by its name; the button opens it. */
  byStore?: string;
};

/**
 * Follows the menu item of the desktop app that looks for updates, for the
 * button in Settings and the rail's update tile: what it is when this is
 * called, then each change. Never called back where neither the app nor a
 * store updates it.
 */
export const followUpdates = (onChange: (item: UpdatesItem) => void): (() => void) => {
  if (!appAnswers()) return () => undefined;
  let changes = 0;
  let stopped = false;
  const unlisten = appListen<UpdatesItem>('updates-changed', (payload) => {
    changes += 1;
    onChange(payload);
  });
  const read = async () => {
    const before = changes;
    const item = await appCommand<UpdatesItem | null>('updates_item');
    // What came meanwhile is newer.
    if (item && changes === before && !stopped) onChange(item);
  };
  unlisten.then(read).catch(() => undefined);
  // The app that started again says nothing of the update that ended it.
  const stopMissed = onAppEventsMissed(() => {
    read().catch(() => undefined);
  });
  return () => {
    stopped = true;
    stopMissed();
    unlisten.then((stop) => stop()).catch(() => undefined);
  };
};

/**
 * Does what that menu item does. What comes of it shows in this view
 * (`appQuestions.ts`).
 */
export const chooseUpdates = (): Promise<void> =>
  appCommand<void>('updates_choose', { view: viewName() });

/** The app in browser tabs, as the desktop app reports it. */
export type BrowserTabsStatus = {
  /** Used, and not turned off since: Dirac listens whenever it runs. */
  enabled: boolean;
  port: number | null;
  listening: boolean;
  /** Why it does not listen while it should. */
  problem: string | null;
  /**
   * Whether tabs go on over HTTPS: `on`, once the system trusts the
   * certificate Dirac made; `unasked` and `declined` where the system asks
   * the user for that; `off` where it cannot be had for now; `never` where
   * this installation does not do it (the app from the Microsoft Store).
   */
  https: 'on' | 'unasked' | 'declined' | 'off' | 'never';
};

export const browserTabsChangedEvent = 'browser-tabs-changed';

export const getBrowserTabsStatus = (): Promise<BrowserTabsStatus> =>
  appCommand<BrowserTabsStatus>('browser_tabs_status');

const browserHttpsQuestionEvent = 'browser-tabs-https-question';
const browserTabsFailedEvent = 'browser-tabs-failed';

/**
 * Opens Dirac in the default browser, listening first if it does not yet.
 * Where the system will ask about the tabs' certificate, the first time
 * opens nothing but `BrowserHttpsQuestion`, which calls this again with
 * the answer: whether to have the system trust it.
 */
export const openInBrowser = async (https?: boolean): Promise<void> => {
  await appCommand<'browser' | 'question'>('browser_tabs_open', { https });
};

/** Hears when that question is to be asked; the returned function stops. */
export const onBrowserHttpsQuestion = (ask: () => void): (() => void) => {
  if (!isDesktopApp()) return () => undefined;
  const unlisten = listen(browserHttpsQuestionEvent, ask);
  return () => {
    unlisten.then((stop) => stop()).catch(() => undefined);
  };
};

/**
 * Hears why Open in Browser in the tray menu opened nothing, which the tray
 * menu cannot say; the returned function stops.
 */
export const onBrowserTabsFailed = (tell: (reason: string) => void): (() => void) => {
  if (!isDesktopApp()) return () => undefined;
  const unlisten = listen<string>(browserTabsFailedEvent, ({ payload }) => tell(payload));
  return () => {
    unlisten.then((stop) => stop()).catch(() => undefined);
  };
};

/** Has the system trust the tabs' certificate, whatever was answered before. */
export const turnOnBrowserHttps = (): Promise<void> => appCommand<void>('browser_tabs_use_https');

/** Turns the browser tabs on, or off, which signs every browser out. */
export const setBrowserTabsEnabled = (enabled: boolean): Promise<void> =>
  appCommand<void>('browser_tabs_set_enabled', { enabled });

/** Follows the browser tabs' state; the returned function stops. */
export const followBrowserTabs = (onChange: (status: BrowserTabsStatus) => void): (() => void) => {
  let stopped = false;
  const unlisten = appListen<BrowserTabsStatus>(browserTabsChangedEvent, (payload) => {
    if (!stopped) onChange(payload);
  });
  getBrowserTabsStatus()
    .then((status) => {
      if (!stopped) onChange(status);
    })
    .catch((err) => console.error('failed to read the browser tabs state:', err));
  return () => {
    stopped = true;
    unlisten.then((stop) => stop()).catch(() => undefined);
  };
};

/**
 * Single sign-on in a window of the desktop app, which uses the app's proxy:
 * opens `url` and resolves to the login token once the homeserver sends the
 * window back to `back`. Rejects when the window is closed first, and with
 * an error `inAppUnavailable` recognizes when it cannot open as it must.
 */
export const ssoInApp = (url: string, back: string): Promise<string> =>
  appCommand<string>('sso_in_app', { url, back });

/**
 * A page of the homeserver's (single sign-on to confirm who is there, a
 * CAPTCHA) in the same window as `ssoInApp`. Resolves once the user closes
 * it.
 */
export const pageInApp = (url: string): Promise<void> => appCommand<void>('page_in_app', { url });

const UNAVAILABLE = 'unavailable: ';

/**
 * Why the app's private window could not open, when that is what an error
 * of `ssoInApp` or `pageInApp` says: it cannot use the proxy, or cannot
 * keep nothing, on this system.
 */
export const inAppUnavailable = (error: unknown): string | undefined =>
  typeof error === 'string' && error.startsWith(UNAVAILABLE)
    ? error.slice(UNAVAILABLE.length)
    : undefined;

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
const inDesktopShell = typeof window !== 'undefined' && appAnswers();

if (inDesktopShell) {
  whenDesktopSettings().catch((err) => {
    console.error('failed to load desktop settings:', err);
  });
  // Process-lifetime subscription, intentionally never unlistened: the
  // snapshot must stay fresh for as long as the app runs so the synchronous
  // guards below answer correctly.
  appListen<DesktopSettings>(desktopSettingsChangedEvent, (settings) => {
    applyDesktopSettingsSnapshot(settings);
  }).catch((err) => {
    console.error('failed to subscribe to desktop settings changes:', err);
  });
  // A browser tab that may have missed a change reads them again.
  onAppEventsMissed(() => {
    getDesktopSettings()
      .then(applyDesktopSettingsSnapshot)
      .catch(() => undefined);
  });
}

export const subscribeDesktopSettings = (listener: () => void): (() => void) => {
  desktopSettingsListeners.add(listener);
  return () => {
    desktopSettingsListeners.delete(listener);
  };
};

export const getDesktopSettingsSnapshot = (): DesktopSettings | undefined => desktopSettings;

/** Whether the app leaves calls out: on iOS, for now. Their buttons are then not shown. */
export const callsLeftOut = (): boolean => isTauriApp() && isIOS();

// Fail closed: in the desktop shell, "settings not loaded yet (or failed to
// load)" must count as disabled — this is the kill switch that keeps WebRTC
// from leaking the real IP, and an unresolved fetch is not proof that calls
// are allowed. Outside the desktop shell there is no such setting.
/**
 * Whether the web engine can make calls at all: some builds of WebKitGTK,
 * Ubuntu's among them, come without WebRTC.
 */
export const webrtcMissing = (): boolean =>
  callsLeftOut() || typeof window.RTCPeerConnection !== 'function';

export const areCallsDisabled = (): boolean => {
  if (ownerCallMode() === 'off') return true;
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

/** A click on a notification the desktop app showed. */
export type ShellNotificationClick = {
  /** The account the notification was for. */
  account: string;
  opens: 'room' | 'invites' | 'verification' | 'call';
  roomId?: string;
  /** The event the notification was for, while the app knows it. */
  eventId?: string;
};

/**
 * Whether the system lets the desktop app show its own notifications: macOS
 * asks the user once, and it and Windows have a switch in their settings.
 */
export const shellNotificationPermission = (): Promise<PermissionState> =>
  appCommand('notification_permission');

/**
 * Tells the desktop app whether the user wants notifications, whether they
 * say what a message says, and which accounts stay quiet on this device. It
 * shows none while they are off or for such an account, and closes what it
 * shows when that changes.
 */
export const setShellNotificationSettings = (
  enabled: boolean,
  content: boolean,
  quiet: string[]
): Promise<void> => invoke('set_notification_settings', { enabled, content, quiet });

/** A notification's picture as the desktop app takes it: the pixels, row by row. */
const shellPicture = (canvas: HTMLCanvasElement) => {
  const { width, height } = canvas;
  const pixels = canvas.getContext('2d')?.getImageData(0, 0, width, height).data;
  if (!pixels) return undefined;
  let binary = '';
  for (let at = 0; at < pixels.length; at += 8192) {
    binary += String.fromCharCode(...pixels.subarray(at, at + 8192));
  }
  return { width, height, rgba: btoa(binary) };
};

/**
 * Asks the desktop app to show the notification for an event the backend
 * announced to `account`. The app checks the event and writes the
 * notification itself; it replaces the room's previous one.
 */
export const showShellNotification = (
  account: string,
  roomId: string,
  eventId: string,
  picture: HTMLCanvasElement
): Promise<void> =>
  invoke('show_notification', { account, roomId, eventId, picture: shellPicture(picture) });

/**
 * Puts `picture` into the notification the desktop app shows for an event,
 * if it still shows it.
 */
export const setShellNotificationPicture = (
  account: string,
  roomId: string,
  eventId: string,
  picture: HTMLCanvasElement
): Promise<void> =>
  invoke('set_notification_picture', { account, roomId, eventId, picture: shellPicture(picture) });

/** Asks the desktop app to show how many new invitations `account` has. */
export const showShellInviteNotification = (account: string): Promise<void> =>
  invoke('show_invite_notification', { account });

/** Asks the desktop app to show the verification request another device of `account` sent. */
export const showShellSignInNotification = (account: string): Promise<void> =>
  invoke('show_sign_in_notification', { account });

/**
 * Asks the desktop app to show that a call rings `account`. It takes the
 * notification away once the backend says that the ring ended.
 */
export const showShellCallNotification = (
  account: string,
  ring: RingRef,
  title: string
): Promise<void> => invoke('show_call_notification', { account, ring, title });

/** Takes the notification of `ring` away: this page rings no more for it. */
export const hideShellCallNotification = (account: string, ring: RingRef): Promise<void> =>
  invoke('hide_call_notification', { account, ring });

/** Calls `handler` when a notification the app showed is clicked. */
export const onShellNotificationClick = (
  handler: (click: ShellNotificationClick) => void
): (() => void) => {
  let stop: (() => void) | undefined;
  let stopped = false;
  listen<ShellNotificationClick>('notification-clicked', (event) => handler(event.payload)).then(
    (unlisten) => {
      if (stopped) unlisten();
      else stop = unlisten;
    },
    (error) => {
      // eslint-disable-next-line no-console
      console.error('failed to listen for notification clicks:', error);
    }
  );
  return () => {
    stopped = true;
    stop?.();
  };
};
