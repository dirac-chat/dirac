import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { isDesktopApp, isTauriApp } from './desktop';
import { isMacOS } from './user-agent';

export type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/**
 * What may capture on the page: a call (microphone, camera and screen) or
 * the QR scanner (the camera alone).
 */
export type CapturePurpose = 'call' | 'scan';

type AndroidPermissionBridge = Pick<MessagePort, 'addEventListener' | 'removeEventListener'> & {
  postMessage: (message: string) => void;
};

/** Which of the devices asked for the page may use. */
export type CaptureAllowed = { audio: boolean; video: boolean };

const NOTHING_ALLOWED: CaptureAllowed = { audio: false, video: false };

/**
 * Asks Android, through the activity, for the devices, with the system's questions where it has
 * not been answered yet: before anything captures, since the webview's own request is refused as
 * a whole when one of its devices is. Everywhere else what is asked for is allowed here.
 */
export const requestAndroidCapture = (
  audio: boolean,
  video: boolean,
  signal: AbortSignal
): Promise<CaptureAllowed> => {
  const { __diracCapturePermissions: bridge } = window as Window & {
    __diracCapturePermissions?: AndroidPermissionBridge;
  };
  if (signal.aborted) return Promise.resolve(NOTHING_ALLOWED);
  if (!bridge || (!audio && !video)) return Promise.resolve({ audio, video });

  return new Promise<CaptureAllowed>((resolve, reject) => {
    const id = crypto.randomUUID();
    let media = 'video';
    if (audio) media = video ? 'both' : 'audio';
    let cleanup: () => void;
    const receive = (event: MessageEvent<string>) => {
      if (typeof event.data !== 'string' || !event.data.startsWith(`${id}:`)) return;
      cleanup();
      const given = event.data.slice(id.length + 1).split(',');
      resolve({ audio: given.includes('audio'), video: given.includes('video') });
    };
    const cancel = () => {
      cleanup();
      resolve(NOTHING_ALLOWED);
      bridge.postMessage(`${id}:cancel`);
    };
    cleanup = () => {
      bridge.removeEventListener('message', receive);
      signal.removeEventListener('abort', cancel);
    };
    bridge.addEventListener('message', receive);
    signal.addEventListener('abort', cancel);
    try {
      bridge.postMessage(`${id}:${media}`);
    } catch (error) {
      cleanup();
      reject(error);
    }
  }).catch(() => NOTHING_ALLOWED);
};

/**
 * The desktop and Android shells' entry for one call frame or one scanner
 * (`capture_begin`, `capture_loaded`, `capture_end` in
 * `src-tauri/src/media_permission.rs`), kept for the webview and page that
 * took it. The shell refuses capture outside a live entry; an entry also ends
 * with its page. In a browser there is nothing to take.
 */
export type CaptureGrant = {
  /**
   * Resolves once the shell holds the entry (or could not take it): what
   * captures is loaded only after.
   */
  ready: Promise<void>;
  /**
   * Once `ready`: for a call, whether the shell lets the call's frame capture
   * the screen (the macOS app decides it itself); `undefined` where the
   * webview's engine alone decides, or there is no shell.
   */
  readonly screen: boolean | undefined;
  /** What captures has loaded: documents the page makes from now on are not its own. */
  loaded: () => void;
  /** Gives the entry back. Once ended it stays ended. */
  end: () => void;
};

/** What `capture_begin` answers: its number, and for a call what it means for the screen. */
type Entry = { grant: number; screen?: boolean };

const entryOf = (answer: unknown): Entry | undefined => {
  if (typeof answer === 'number') return { grant: answer };
  if (typeof answer !== 'object' || answer === null) return undefined;
  const { grant, screen } = answer as Record<string, unknown>;
  if (typeof grant !== 'number') return undefined;
  return { grant, screen: typeof screen === 'boolean' ? screen : undefined };
};

export const captureGrant = (
  purpose: CapturePurpose,
  /** The shell; `null` where there is none (a browser). */
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CaptureGrant => {
  let ended = false;
  let loaded = false;
  let current: number | undefined;
  let screen: boolean | undefined;
  const giveBack = (grant: number) => {
    invoke?.('capture_end', { grant }).catch(() => undefined);
  };
  const tellLoaded = (grant: number) => {
    invoke?.('capture_loaded', { grant }).catch(() => undefined);
  };
  const ready = (async () => {
    if (!invoke) return;
    try {
      const entry = entryOf(await invoke<unknown>('capture_begin', { purpose }));
      if (!entry) return;
      current = entry.grant;
      screen = entry.screen;
      // Ended while the shell was taking it: given back as soon as it is known.
      if (ended) giveBack(entry.grant);
      else if (loaded) tellLoaded(entry.grant);
    } catch {
      // Refused (calls disabled), or an older shell: nothing to give back.
    }
  })();
  return {
    ready,
    get screen() {
      return screen;
    },
    loaded: () => {
      if (loaded || ended) return;
      loaded = true;
      if (current !== undefined) tellLoaded(current);
    },
    end: () => {
      if (ended) return;
      ended = true;
      if (current !== undefined) giveBack(current);
    },
  };
};

/**
 * A call frame's entry over its life: taken when the frame is made, given
 * back when the user hangs up, when Element Call shows its error page, and
 * when the frame is removed. Never taken again: a Reconnect is a new frame
 * with an entry of its own.
 */
export type CallCapture = {
  /** Resolves once the shell holds the entry: the frame loads only after. */
  ready: Promise<void>;
  /** Once `ready`: whether the shell lets the frame capture the screen (see `CaptureGrant`). */
  readonly screen: boolean | undefined;
  /** The frame has loaded Element Call. */
  loaded: () => void;
  /** Element Call's error page shows: the frame captures nothing more. */
  onError: () => void;
  /** The user hung up, or Element Call did: the call captures nothing more. */
  hangUp: () => void;
  /** The frame is gone. */
  dispose: () => void;
  /** Whether the call captures nothing more. */
  readonly ended: boolean;
};

export const callCapture = (
  invoke: Invoke | null = isTauriApp() ? tauriInvoke : null
): CallCapture => {
  const grant = captureGrant('call', invoke);
  let ended = false;
  const end = () => {
    ended = true;
    grant.end();
  };
  return {
    ready: grant.ready,
    get screen() {
      return grant.screen;
    },
    loaded: grant.loaded,
    onError: end,
    hangUp: end,
    dispose: end,
    get ended() {
      return ended;
    },
  };
};

/**
 * Whether a call offers to share the screen: as the shell says where it
 * decides (the macOS app, whose page itself has no `getDisplayMedia`, only
 * the call's frame), else where the engine can (Android's WebView cannot).
 */
export const offersScreenSharing = (engineCan: boolean, shell: boolean | undefined): boolean =>
  shell ?? engineCan;

/**
 * Keeps a screen the user picked after the call ended out of it: a picker
 * left open over a hang-up may still answer, and the stream it gives the
 * call's frame (`mediaDevices`, of that frame) is stopped and refused when
 * `ended` says the call captures nothing more.
 */
export const keepLateScreensOut = (
  mediaDevices: Pick<MediaDevices, 'getDisplayMedia'> | undefined,
  ended: () => boolean
): void => {
  const asked = mediaDevices?.getDisplayMedia;
  if (!mediaDevices || typeof asked !== 'function') return;
  // eslint-disable-next-line no-param-reassign
  mediaDevices.getDisplayMedia = function getDisplayMedia(
    this: unknown,
    ...args: Parameters<MediaDevices['getDisplayMedia']>
  ) {
    return asked.apply(this ?? mediaDevices, args).then((stream) => {
      if (!ended()) return stream;
      stream.getTracks().forEach((track) => track.stop());
      throw new DOMException('The call has ended.', 'NotAllowedError');
    });
  };
};

/**
 * Whether the app's shell decides on screen sharing, and says so to every
 * call (`capture.screen`): the macOS app's, whose webview shares a screen
 * only as the shell lets it. Elsewhere the page's engine and the user
 * decide, as in any browser.
 */
export const shellDecidesScreen = (): boolean => isDesktopApp() && isMacOS();
