/**
 * How this page reaches what it is shown in: the one place, with the
 * transports (`src/backend/*Transport.ts`) and `src/backend/serverHost.ts`,
 * that may ask which host it runs on (`web/tests/support/hostGuards.mjs`).
 *
 * It answers HOW, never WHETHER: a feature asks for the app's command or
 * event, and gets it the way this page can have it. The desktop app's
 * window has Tauri's; a browser tab of the desktop app is one more window of
 * the app and asks the app the same commands over its own server
 * (`/_dirac/app/<command>`, `/_dirac/app/notices`,
 * `backend/host-server/src/app.rs`), with the same arguments and answers.
 * Pages with no app (the web client, a Dirac server's) have no app to ask.
 */
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { desktopTabHost, SERVER_BASE, serverHostAvailable } from '../../backend/serverHost';
import { isAndroid, isIOS, mobileOrTablet, ua } from '../utils/user-agent';

type TauriWindow = Window & {
  __TAURI__?: unknown;
  __TAURI_INTERNALS__?: unknown;
};

/**
 * Running inside the Tauri shell at all, desktop or Android: Tauri injects
 * its internals on every platform.
 */
export const isTauriApp = (): boolean => {
  if (typeof window === 'undefined') return false;
  const tauriWindow = window as TauriWindow;
  return isTauri() || !!tauriWindow.__TAURI__ || !!tauriWindow.__TAURI_INTERNALS__;
};

/** The desktop app's own window (Android is a Tauri app but not desktop). */
export const isDesktopApp = (): boolean => isTauriApp() && !mobileOrTablet();

/**
 * Whether the app's shell answers this page's requests for the microphone and
 * the camera (`src-tauri/src/media_permission.rs`): no question is shown for
 * them, and who may have them is set in the system. In a browser, and so in a
 * tab of the desktop app, the browser asks and keeps the answers.
 */
export const shellGivesDevices = (): boolean => isTauriApp();

/**
 * The desktop app's small window, which shows nothing but a question asked
 * from its tray menu (`src-tauri/src/question_window.rs`).
 */
const QUESTION_WINDOW = 'questions';

type WindowLabel = { metadata?: { currentWindow?: { label?: string } } };

export const inQuestionWindow = (): boolean =>
  isDesktopApp() &&
  ((window as TauriWindow).__TAURI_INTERNALS__ as WindowLabel | undefined)?.metadata?.currentWindow
    ?.label === QUESTION_WINDOW;

/** The name a tab gives itself, for as long as its page lives. */
const TAB_NAME: string =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

/**
 * Which of the desktop app's views this page is, as the app names them: what
 * is asked for here shows here (`src-tauri/src/questions.rs`).
 */
export const viewName = (): string => {
  if (desktopTabHost()) return TAB_NAME;
  return inQuestionWindow() ? QUESTION_WINDOW : 'window';
};

/** Where the app answers a tab's commands and tells it its events. */
const APP_BASE = `${SERVER_BASE}/app`;

/**
 * Whether the desktop app answers this page: its window, or one of its
 * browser tabs. What the app does (its settings, its updates, what it keeps
 * between starts) is then this page's to show and change.
 */
export const appAnswers = (): boolean => isDesktopApp() || desktopTabHost();

/**
 * Asks the desktop app `command` with `args`, as its window does: Tauri's
 * invoke in the window, the app's own server in a tab.
 */
export const appCommand = async <T>(
  command: string,
  args: Record<string, unknown> = {}
): Promise<T> => {
  if (!desktopTabHost()) return invoke<T>(command, args);
  const answer = await fetch(`${APP_BASE}/${encodeURIComponent(command)}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const value = await answer.json().catch(() => null);
  if (!answer.ok) {
    // The window is refused with the command's own error text, as Tauri
    // rejects; so is a tab.
    return Promise.reject(
      typeof value?.error === 'string' ? value.error : `${command}: ${answer.status}`
    );
  }
  return value as T;
};

type Notice = { event: string; payload: unknown };
type Hearing = (payload: unknown) => void;

const hearings = new Map<string, Set<Hearing>>();
const afterBehind = new Set<() => void>();
let notices: EventSource | undefined;
let heardBefore = false;
const HEAR_AGAIN_MS = 2_000;

const hearNotices = (): void => {
  if (notices) return;
  // By its name the app knows that this tab is open.
  notices = new EventSource(`${APP_BASE}/notices?view=${encodeURIComponent(viewName())}`, {
    withCredentials: true,
  });
  notices.onmessage = ({ data }) => {
    let notice: Notice;
    try {
      notice = JSON.parse(data);
    } catch {
      return;
    }
    hearings.get(notice.event)?.forEach((hear) => hear(notice.payload));
  };
  // A tab that read too slowly missed some: whoever keeps state loads it
  // again, as after a reconnect.
  const again = () => afterBehind.forEach((load) => load());
  notices.addEventListener('behind', again);
  notices.onopen = () => {
    if (heardBefore) again();
    heardBefore = true;
  };
  // The browser connects again by itself, but gives up for good at an
  // answer that is an error, as the app gives while it starts.
  notices.onerror = () => {
    if (notices?.readyState !== EventSource.CLOSED) return;
    notices = undefined;
    setTimeout(hearNotices, HEAR_AGAIN_MS);
  };
};

/**
 * Hears the desktop app's `event` as its window does. Resolves to a function
 * that stops hearing it, as Tauri's listen does.
 */
export const appListen = async <T>(
  event: string,
  hear: (payload: T) => void
): Promise<() => void> => {
  if (!desktopTabHost()) {
    return listen<T>(event, ({ payload }) => hear(payload));
  }
  hearNotices();
  const heard: Hearing = (payload) => hear(payload as T);
  let set = hearings.get(event);
  if (!set) {
    set = new Set();
    hearings.set(event, set);
  }
  set.add(heard);
  return () => {
    hearings.get(event)?.delete(heard);
  };
};

/**
 * Calls `load` when a tab may have missed some of the app's events (it fell
 * behind, or its connection to the app came back): what it keeps from them
 * is then loaded again. The window misses none.
 */
export const onAppEventsMissed = (load: () => void): (() => void) => {
  if (!desktopTabHost()) return () => undefined;
  afterBehind.add(load);
  return () => {
    afterBehind.delete(load);
  };
};

/**
 * Who shows the notifications of this page's accounts, each the way its
 * system shows an app's:
 * - `android`: the Android app, natively, also while the page does not run;
 * - `ios`: iOS itself, which shows each push of the homeserver, also while the
 *   app does not run, without what the message says;
 * - `app`: the desktop app, as the system's own with Dirac's name. Its window
 *   has it show them for every window of the app, its browser tabs
 *   included, so that each shows once wherever the user is (`notifiesHere`);
 * - `page`: the page, through the browser's notifications, as in any browser.
 */
export type Notifier = 'android' | 'ios' | 'app' | 'page';

export const notifier = (): Notifier => {
  if (isTauriApp() && isAndroid()) return 'android';
  if (isTauriApp() && isIOS()) return 'ios';
  return appAnswers() ? 'app' : 'page';
};

/** Whether notifications show without the page, as on a phone. */
export const notifiesNatively = (): boolean => ['android', 'ios'].includes(notifier());

/**
 * Whether the app's shell has to keep a call going while the app is not on
 * the screen, and decides where its sound goes (`utils/shellCall.ts`): the
 * Android app, and the iPhone and iPad app. A browser, and the desktop app's
 * window, go on by themselves and follow the system's choice for the sound.
 */
export const keepsCalls = (): boolean => isTauriApp() && (isAndroid() || isIOS());

/** Who lists the places a call's sound can go, where `keepsCalls`: iOS has a list of its own. */
export const listsCallOutputs = (): 'page' | 'system' =>
  isTauriApp() && isIOS() ? 'system' : 'page';

/**
 * Whether the user can go on with a call that a phone call holds, which puts
 * the phone call on hold instead (`utils/shellCall.ts`). Android lets no app
 * do that: there the call waits for the end of the phone call.
 */
export const resumesHeldCalls = (): boolean => !isAndroid();

/**
 * Whether this page is the one that has its accounts' notifications shown
 * (and the one that rings for a call no window is looking at): every page
 * but a browser tab of the desktop app, whose window does it for all of the
 * app's windows, so that each notification shows once.
 */
export const notifiesHere = (): boolean => !desktopTabHost();

/**
 * How single sign-on comes back to Dirac: `backend`, where the backend
 * signs on through the system's browser and hears the answer itself
 * (`ssoLoopback`); `page`, where the homeserver sends the browser back to
 * this page. A browser tab of the desktop app has the app's backend, which
 * signs on as for the app's window: a tab's address is its secret name, and
 * is never given to a homeserver.
 */
export const ssoReturn = (capabilities: readonly string[]): 'backend' | 'page' =>
  capabilities.includes('ssoLoopback') || desktopTabHost() ? 'backend' : 'page';

/**
 * Where this page's backend runs, which is how the page reaches it (the
 * transports) and what keeps its data:
 * - `app`: in the desktop or Android app's own process;
 * - `server`: in the program that served the page, a Dirac server or the
 *   desktop app serving its browser tab, for every tab it serves;
 * - `page`: in the web client's workers, which its tabs share.
 * Every feature is the same on each; what differs is only how it gets
 * there (a file too large for the browser's own storage, a restart that
 * a reload cannot do).
 */
export const backendRuns = (): 'app' | 'server' | 'page' => {
  if (isTauriApp()) return 'app';
  return serverHostAvailable() ? 'server' : 'page';
};

/**
 * What fetches what other sites answer for the page (FxTwitter's posts and
 * their pictures and videos): the page itself, as in the apps' window and
 * the web client, or on a page of a Dirac server the server, whose pages
 * connect to it alone so that the browser never asks the homeserver
 * (page-policy.json, `noHomeserver`). A browser tab of the desktop app
 * loads pictures and videos itself, as the app's window does.
 */
export const otherSitesFetchedBy = (): 'page' | 'server' =>
  serverHostAvailable() && !desktopTabHost() ? 'server' : 'page';

/**
 * What asks another site for something a script reads (FxTwitter's answers, a
 * linked picture to save): the browser tells that site the page's address
 * (`Origin`), which for a browser tab of the desktop app is its secret name.
 * So the app asks there, as a Dirac server does for its pages.
 */
export const otherSitesAskedBy = (): 'page' | 'server' =>
  serverHostAvailable() ? 'server' : 'page';

/**
 * How the page has a picture of a homeserver nobody is signed in to yet:
 * `read`, by a script, which checks it before it is shown; or `shown`, by an
 * element alone, in a browser tab of the desktop app, whose address a script's
 * request would tell the homeserver.
 */
export const signInPictures = (): 'read' | 'shown' => (desktopTabHost() ? 'shown' : 'read');

/**
 * Which program keeps this page's sessions, and so what the homeserver
 * calls the device and what a lost connection is to: the Android app; the
 * iPhone and iPad app; the desktop app, for its window and its browser tabs
 * alike; a Dirac server; or this browser.
 */
export const sessionsKeptBy = (): 'android' | 'ios' | 'desktop' | 'server' | 'browser' => {
  if (isTauriApp() && isAndroid()) return 'android';
  if (isTauriApp() && isIOS()) return 'ios';
  if (isDesktopApp() || desktopTabHost()) return 'desktop';
  return serverHostAvailable() ? 'server' : 'browser';
};

/**
 * Whether lists and pages run on under the bar at the screen's lower edge, as
 * in every app of an iPhone or iPad; elsewhere they end above what is there.
 */
export const listsRunOn = (): boolean => sessionsKeptBy() === 'ios';

/**
 * Whether the page may be ended without hearing of it, or too late to keep
 * anything, so that the composer keeps its text as it is typed and not only
 * when it goes: in every app. Android and iOS end one at any moment, the
 * Linux app loads its page again when WebKitGTK's page process ends (a
 * crash), and on macOS and Windows a draft was lost when the app quit or
 * restarted for an update.
 * A browser lets the composer go first, or says that the page ends.
 */
export const pageMayEndUnheard = (): boolean => isTauriApp();

/**
 * Who gives the page the files and pictures the user pastes: the paste event
 * itself, or in the Linux app's window the app
 * (`src-tauri/src/pasted_files.rs`), as WebKitGTK leaves them out of it.
 */
export const pastedFilesFrom = (): 'event' | 'app' =>
  isDesktopApp() && ua().os.name === 'Linux' ? 'app' : 'event';

/**
 * What a browser cannot do that one of the apps does, each with why: the
 * one list of them (AGENTS.md, "Every view"), which a feature asks with
 * `has`. Everything else works the same in every view.
 */
export const LIMITS = {
  /**
   * Whether the network is metered. Android tells its apps
   * (`tauri-plugin-connectivity`); no browser tells a page: the Network
   * Information API that comes nearest is in Chromium alone, and says only
   * whether the user asked to save data, never whether the network is paid
   * by the byte. The desktop systems tell their apps nothing Dirac reads.
   * Elsewhere the user says it in Settings, as everyone may.
   */
  meteredSignal: 'android',
  /**
   * Being offered in the system's share sheet. Android offers its apps
   * (`tauri-plugin-sharetarget`); a desktop browser has no share sheet to
   * be offered in, and Chrome on Android offers only a web app installed
   * with a share target in its manifest. Elsewhere a file is shared into
   * Dirac by dropping or pasting it, or with the composer's button.
   */
  shareTarget: 'android',
} as const satisfies Record<string, 'android'>;

/** Whether this page has what `LIMITS` names as only the Android app's. */
export const has = (limit: keyof typeof LIMITS): boolean =>
  LIMITS[limit] === 'android' && isTauriApp() && isAndroid();
