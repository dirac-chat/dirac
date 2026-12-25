import { shellGivesDevices } from '../../host/ways';
import { trimTrailingSlash } from '../../utils/common';
import {
  CallCapture,
  callCapture,
  keepLateScreensOut,
  offersScreenSharing,
  requestAndroidCapture,
  shellDecidesScreen,
} from '../../utils/captureGrant';
import type { BackendClient, BackendError } from '../../../backend/client';
import type { RingRef } from '../../../backend/protocol.gen';
import {
  ElementCallIntent,
  ElementCallThemeKind,
  ElementMediaStateDetail,
  ElementWidgetActions,
} from './types';
import { CallControl, type RefusedDevices } from './CallControl';
import { CallControlState } from './CallControlState';
import { CallErrorReason, CallTeardown } from './CallTeardown';
import { CallBridge, WidgetActionEvent, WidgetMessage } from './CallBridge';
import { followFrameDevices, type CapturedDevice } from './frameDevices';
import { FrameJoins } from './FrameJoins';

/** The widget's ID; the bridge and the driver only take messages that carry it. */
const WIDGET_ID = 'call-embed';

/** Who the call is for: the account, as the widget needs to know it. */
export type CallIdentity = {
  /** The account, as the backend names it. */
  account: string;
  userId: string;
  deviceId: string;
  /** The homeserver's base URL. */
  homeserver: string;
};

export type CallEmbedOptions = {
  client: BackendClient;
  identity: CallIdentity;
  roomId: string;
  intent: ElementCallIntent;
  theme: ElementCallThemeKind;
  container: HTMLElement;
  initialControlState?: CallControlState;
  /** The devices whose refusal the user dismissed in an earlier frame of this call. */
  dismissed?: readonly CapturedDevice[];
  /** What the attempt before was refused, when this one follows it by itself. */
  refused?: RefusedDevices;
  /** The ring the call answers, if it answers one. */
  answering?: RingRef;
  /** The press of Answer the call comes from, if it answers a ring. */
  launch?: string;
};

/** Whether the webview's engine gives the app's page `getDisplayMedia`. */
const engineCanShareScreen = (): boolean =>
  typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function';

/**
 * Element Call's own log store. It starts at load, whatever its URL says, and
 * keeps what its logger writes, which can carry a call's OpenID and LiveKit
 * tokens, in the app's origin, since its frame is the app's. Nothing reads or
 * sends it (no rageshake address is given); it is deleted after every call and
 * when the app starts.
 */
export const CALL_LOG_STORE = 'logs-element-call';

export const forgetCallLogs = (): void => {
  try {
    globalThis.indexedDB?.deleteDatabase(CALL_LOG_STORE);
  } catch {
    // Storage the browser blocks holds no logs either.
  }
};

export class CallEmbed {
  public readonly call: CallBridge;

  public readonly iframe: HTMLIFrameElement;

  public readonly roomId: string;

  /** The ring the call answers, if it answers one. */
  public readonly answering?: RingRef;

  public readonly control: CallControl;

  /** Resolves once Android has said which devices the call may have; the frame loads then. */
  public readonly permissionReady: Promise<void>;

  private readonly container: HTMLElement;

  private readonly disposables: Array<() => void> = [];

  private disposed = false;

  private readonly teardownListeners = new Set<() => void>();

  private readonly teardown = new CallTeardown(
    () => {
      this.teardownListeners.forEach((listener) => listener());
    },
    () => this.onErrorChange()
  );

  private footerObserver: MutationObserver | undefined;

  // Between a hangup and teardown EC is still leaving the MatrixRTC session.
  private leavingState = false;

  // EC has sent its MatrixRTC membership, so it got past authenticating with the SFU.
  private connectedState = false;

  // Heading of EC's error page, if it shows one.
  private errorTitleText: string | undefined;

  private readonly stateListeners = new Set<() => void>();

  // The shell's entry for this frame (microphone, camera and screen): taken before the
  // frame loads, given back on Hang Up, on EC's error page and when the frame goes.
  private capture: CallCapture;

  private readonly joins = new FrameJoins();

  private readonly reconnectListeners = new Set<() => void>();

  private readonly lostListeners = new Set<(error: BackendError) => void>();

  private readonly relayListeners = new Set<(port?: number) => void>();

  // Set once the frame found the Dirac server's call relay out of reach: the
  // UDP port it named, if any.
  private relayUnreachable: { port?: number } | undefined;

  /**
   * EC turns the camera on by default once it has found one, unless the intent is a voice
   * one, and has no URL parameter for the initial mute state. So a call that should start
   * with the camera off uses the voice intents.
   */
  static getIntent(dm: boolean, ongoing: boolean, video: boolean): ElementCallIntent {
    if (ongoing) {
      if (dm) {
        return video ? ElementCallIntent.JoinExistingDM : ElementCallIntent.JoinExistingDMVoice;
      }
      return video ? ElementCallIntent.JoinExisting : ElementCallIntent.JoinExistingVoice;
    }

    if (dm) return video ? ElementCallIntent.StartCallDM : ElementCallIntent.StartCallDMVoice;
    return video ? ElementCallIntent.StartCall : ElementCallIntent.StartCallVoice;
  }

  /**
   * The address Element Call is loaded from, with what it needs to know in its query;
   * `shareScreen` false hides its screen sharing.
   */
  static getWidgetUrl(
    identity: CallIdentity,
    roomId: string,
    intent: ElementCallIntent,
    themeKind: ElementCallThemeKind,
    shareScreen = true
  ): string {
    const params = new URLSearchParams({
      widgetId: WIDGET_ID,
      parentUrl: window.location.origin,
      baseUrl: identity.homeserver,
      roomId,
      userId: identity.userId,
      deviceId: identity.deviceId,
      intent,
      skipLobby: 'true',
      confineToRoom: 'true',
      lang: 'en-EN',
      theme: themeKind,
      // EC >= 0.22 draws a gradient by default; the host view already provides the background.
      background: 'solid',
    });
    if (!shareScreen) params.set('hideScreensharing', 'true');

    const widgetUrl = new URL(
      `${trimTrailingSlash(import.meta.env.BASE_URL)}/public/element-call/index.html`,
      window.location.origin
    );
    widgetUrl.search = params.toString();
    return widgetUrl.href;
  }

  /** The call's frame; it loads `url`, when given, at once. */
  static getIframe(url?: string): HTMLIFrameElement {
    // allow-same-origin on a frame of the app's own origin: Element Call can
    // reach the app's page and storage, as in v1.9.3; it is the app's own
    // copy, never another site's.
    const iframe = document.createElement('iframe');

    iframe.title = 'Call Embed';
    iframe.sandbox =
      'allow-forms allow-scripts allow-same-origin allow-popups allow-modals allow-downloads';
    iframe.allow = 'microphone; camera; display-capture; autoplay; clipboard-write;';
    if (url !== undefined) iframe.src = url;

    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = 'none';
    // Element Call's own root declares no color scheme. A frame whose scheme
    // differs from its element's (the app's root declares the theme's) is
    // painted on an opaque canvas, white behind Element Call's dark theme;
    // with the same scheme it stays transparent over the call view.
    iframe.style.colorScheme = 'normal';

    return iframe;
  }

  constructor({
    client,
    identity,
    roomId,
    intent,
    theme,
    container,
    initialControlState,
    dismissed,
    refused,
    answering,
    launch,
  }: CallEmbedOptions) {
    const url = CallEmbed.getWidgetUrl(identity, roomId, intent, theme);
    // Loaded once the shell holds the frame's capture entry, and has said whether the frame
    // may capture the screen (below).
    const iframe = CallEmbed.getIframe();

    this.roomId = roomId;
    this.answering = answering;
    this.iframe = iframe;
    this.container = container;
    // Listening before the iframe loads, so that no early message is missed.
    this.call = new CallBridge({
      client,
      account: identity.account,
      roomId,
      widgetId: WIDGET_ID,
      url,
      iframe,
      answering,
      launch,
      onConnected: () => this.onConnected(),
    });
    container.append(iframe);

    // On a Dirac server whose calls go through its relay, the frame's own
    // script tells when this device cannot reach that relay.
    const onFrameMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; port?: unknown } | null;
      if (data?.type !== 'dirac-call-relay-unreachable' || this.relayUnreachable) return;
      const unreachable = { port: typeof data.port === 'number' ? data.port : undefined };
      this.relayUnreachable = unreachable;
      this.relayListeners.forEach((listener) => listener(unreachable.port));
    };
    window.addEventListener('message', onFrameMessage);
    this.disposables.push(() => window.removeEventListener('message', onFrameMessage));

    const controlState = initialControlState ?? new CallControlState(true, false, true);
    this.capture = callCapture();
    this.control = new CallControl(controlState, this.call, iframe, {
      dismissed,
      refused,
    });
    const permission = new AbortController();
    this.disposables.push(() => permission.abort());
    /** The devices Android allows of those the frame asks for. */
    const allow = async (devices: CapturedDevice[]): Promise<CapturedDevice[]> => {
      const asked = devices.filter((device) => !this.control.withholds(device));
      const allowed = await requestAndroidCapture(
        asked.includes('audio'),
        asked.includes('video'),
        permission.signal
      );
      return asked.filter((device) => allowed[device]);
    };
    // The call starts with what is allowed; what is refused shows as off, and is told.
    this.permissionReady = this.capture.ready.then(async () => {
      const wanted: CapturedDevice[] = [];
      if (controlState.microphone) wanted.push('audio');
      if (controlState.video) wanted.push('video');
      const allowed = await allow(wanted);
      const missing = wanted.filter((device) => !allowed.includes(device));
      if (this.disposed || missing.length === 0) return;
      this.control.onCaptureAnswer(
        Object.fromEntries(missing.map((device) => [device, 'blocked']))
      );
    });
    let loading = false;
    this.permissionReady.then(() => {
      if (this.disposed) return;
      // The macOS app's shell always says; no word from it (an older shell, a failed
      // request) is no screen sharing there, whatever the page itself has.
      const shell = this.capture.screen ?? (shellDecidesScreen() ? false : undefined);
      const shareScreen = offersScreenSharing(engineCanShareScreen(), shell);
      this.control.setScreenshareOffered(shareScreen);
      this.teardown.start();
      loading = true;
      iframe.src = shareScreen
        ? url
        : CallEmbed.getWidgetUrl(identity, roomId, intent, theme, false);
    });
    const onLoad = () => {
      // The frame's first document, before Element Call's, is not the call's.
      let path: string | undefined;
      try {
        path = iframe.contentWindow?.location.pathname;
      } catch {
        path = undefined;
      }
      if (!loading || !path?.endsWith('/element-call/index.html')) return;
      iframe.removeEventListener('load', onLoad);
      try {
        const devices = iframe.contentWindow?.navigator.mediaDevices;
        keepLateScreensOut(devices, () => this.capture.ended);
        followFrameDevices(
          devices,
          (answer) => this.control.onCaptureAnswer(answer),
          shellGivesDevices(),
          allow
        );
      } catch {
        // A frame the page cannot reach captures nothing for it.
      }
      this.capture.loaded();
    };
    iframe.addEventListener('load', onLoad);
    this.disposables.push(() => iframe.removeEventListener('load', onLoad));

    let initialMediaEvent = true;
    this.disposables.push(
      this.listenAction<ElementMediaStateDetail['data']>(ElementWidgetActions.DeviceMute, (evt) => {
        if (initialMediaEvent) {
          initialMediaEvent = false;
          this.control.applyState();
          return;
        }
        this.control.onMediaState({
          detail: { data: evt.detail.data },
        } as CustomEvent<ElementMediaStateDetail>);
      })
    );

    this.start();
  }

  get document(): Document | undefined {
    return this.iframe.contentDocument ?? this.iframe.contentWindow?.document;
  }

  public setTheme(theme: ElementCallThemeKind) {
    return this.call.send('theme_change', { name: theme }).catch(() => undefined);
  }

  public async hangup() {
    this.joins.hungUp = true;
    // Nothing is captured for a call the user hung up, from now on, and Share goes.
    this.capture.hangUp();
    this.control.setLeaving();
    // A failed EC may be dead: don't wait for it.
    if (this.error) {
      this.teardown.onClose();
      return;
    }
    // EC answers by leaving and asking to be closed; tear down anyway if it never does.
    this.setLeaving(true);
    this.teardown.onHangupRequested();
    await this.call.send(ElementWidgetActions.HangupCall, {}).catch(() => undefined);
  }

  public get leaving(): boolean {
    return this.leavingState;
  }

  public get connected(): boolean {
    return this.connectedState;
  }

  /** Set when EC failed, or never connected; its own error page then needs to be shown. */
  public get error(): CallErrorReason | undefined {
    return this.teardown.error;
  }

  public get errorTitle(): string | undefined {
    return this.error ? this.errorTitleText : undefined;
  }

  /** Whether the call is joined: by a join this frame took, until the widget left. */
  public get joined(): boolean {
    return this.joins.joined;
  }

  /** Called when `joined`, `leaving`, `connected` or `error` changes. */
  public onStateChange(callback: () => void): () => void {
    this.stateListeners.add(callback);
    return () => {
      this.stateListeners.delete(callback);
    };
  }

  private emitStateChange(): void {
    this.stateListeners.forEach((listener) => listener());
  }

  private setLeaving(leaving: boolean): void {
    if (this.leavingState === leaving) return;
    this.leavingState = leaving;
    this.emitStateChange();
  }

  private onConnected(): void {
    this.teardown.onConnected();
    if (this.connectedState) return;
    this.connectedState = true;
    this.emitStateChange();
  }

  private onErrorChange(): void {
    // EC's error page captures nothing, and a Reconnect from it is a new frame.
    if (this.error) {
      this.joins.failed = true;
      this.capture.onError();
      this.control.setLeaving();
      this.leavingState = false;
      // EC's error page (ErrorView) titles the error with its only `h1`.
      try {
        this.errorTitleText = this.document?.querySelector('h1')?.textContent?.trim() || undefined;
      } catch {
        this.errorTitleText = undefined;
      }
    }
    this.emitStateChange();
  }

  /**
   * Called once Element Call is done and the embed should be disposed of: after it asks to
   * be closed, or a while after a hangup if it never does.
   */
  public onTeardown(callback: () => void): () => void {
    this.teardownListeners.add(callback);
    return () => {
      this.teardownListeners.delete(callback);
    };
  }

  /**
   * Called when the user asks EC's error page to reconnect: the host disposes of this frame
   * and starts the call again in a new one, with the user's media choices.
   */
  public onReconnect(callback: () => void): () => void {
    this.reconnectListeners.add(callback);
    return () => {
      this.reconnectListeners.delete(callback);
    };
  }

  /**
   * The frame found the Dirac server's call relay out of reach from this
   * device (on UDP `port`): the call cannot connect, and never connects
   * another way. Told also when that was before this.
   */
  public onRelayUnreachable(callback: (port?: number) => void): () => void {
    const early = this.relayUnreachable;
    let removed = false;
    if (early) {
      queueMicrotask(() => {
        if (!removed) callback(early.port);
      });
    } else {
      this.relayListeners.add(callback);
    }
    return () => {
      removed = true;
      this.relayListeners.delete(callback);
    };
  }

  /** What the user chose for the call's media, for a new frame to start with. */
  public mediaChoices(): { microphone: boolean; video: boolean; sound: boolean } {
    return this.control.mediaChoices();
  }

  /** What the frame was refused and the user has not asked for again since. */
  public refusals(): RefusedDevices {
    return this.control.refusals();
  }

  /** The devices whose refusal the user dismissed, for a new frame to start with. */
  public dismissedDevices(): CapturedDevice[] {
    return this.control.dismissedDevices();
  }

  /** The driver could not start the call (the stream ended before the widget was ready). */
  /** The call ended before the widget was ready; told also when that was before this. */
  public onPreparingError(callback: (error: unknown) => void) {
    const early = this.call.preparingError;
    if (early !== undefined) {
      let removed = false;
      queueMicrotask(() => {
        if (!removed) callback(early);
      });
      return () => {
        removed = true;
      };
    }
    return this.listenEvent<unknown>('error:preparing', callback);
  }

  /** The driver has told the widget what it may do. */
  public onReady(callback: () => void) {
    if (this.call.ready) queueMicrotask(callback);
    return this.listenEvent('ready', callback);
  }

  private start() {
    this.disposables.push(
      this.listenAction(ElementWidgetActions.JoinCall, this.onCallJoined.bind(this))
    );
    // EC posts the hangup before it has left the MatrixRTC session, so disposing here would
    // drop its leave; it asks to be closed once that is done (not after an error though).
    this.disposables.push(
      this.listenAction(ElementWidgetActions.HangupCall, this.onCallHangup.bind(this))
    );
    this.disposables.push(
      this.listenAction(ElementWidgetActions.Close, () => this.teardown.onClose())
    );
    this.disposables.push(
      this.listenAction<{ value?: boolean }>('set_always_on_screen', async (evt) => {
        // EC gives this up when leaving (then asks to be closed) or on an error (then not).
        if (evt.detail.data?.value === false) this.teardown.onAlwaysOnScreenOff();
        return { success: true };
      })
    );
    // The driver went away while the call ran: nothing reaches Matrix any more.
    this.disposables.push(
      this.listenEvent<BackendError>('error:driver', (error) => {
        if (!this.joins.hungUp && !this.leavingState) {
          this.lostListeners.forEach((listener) => listener(error));
        }
        this.teardown.onClose();
      })
    );
  }

  /**
   * Called when the call is cut off: its driver went away while nobody was leaving. The
   * embed is torn down right after.
   */
  public onLost(callback: (error: BackendError) => void): () => void {
    this.lostListeners.add(callback);
    return () => {
      this.lostListeners.delete(callback);
    };
  }

  /** Stops the widget messaging and removes the iframe, and Element Call's logs with it. */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardown.dispose();
    this.capture.dispose();
    this.footerObserver?.disconnect();
    this.footerObserver = undefined;
    this.disposables.forEach((disposable) => {
      disposable();
    });
    this.call.stop();
    this.iframe.src = 'about:blank';
    if (this.iframe.parentNode === this.container) this.container.removeChild(this.iframe);
    this.control.dispose();
    forgetCallLogs();
  }

  private onCallJoined(): void {
    const meaning = this.joins.join();
    if (meaning === 'ignore') return;
    // EC's Reconnect, from its error page: never a rejoin inside this frame.
    if (meaning === 'reconnect') {
      this.reconnectListeners.forEach((listener) => listener());
      return;
    }
    this.teardown.onJoin();
    this.leavingState = false;
    this.emitStateChange();
    // EC announces the join before it renders its footer.
    this.whenFooterRendered(() => {
      this.applyStyles();
      this.control.startObserving();
    });
  }

  private onCallHangup(): void {
    this.capture.hangUp();
    this.control.setLeaving();
    this.joins.left();
    this.leavingState = true;
    this.emitStateChange();
    this.teardown.onHangup();
  }

  private whenFooterRendered(callback: () => void): void {
    this.footerObserver?.disconnect();
    this.footerObserver = undefined;

    const doc = this.document;
    if (!doc?.body) return;
    const rendered = () => doc.querySelector('[data-testid="incall_leave"]') !== null;
    if (rendered()) {
      callback();
      return;
    }

    const observer = new MutationObserver(() => {
      if (!rendered()) return;
      observer.disconnect();
      this.footerObserver = undefined;
      callback();
    });
    observer.observe(doc.body, { childList: true, subtree: true });
    this.footerObserver = observer;
  }

  private applyStyles(): void {
    const doc = this.document;
    if (!doc) return;

    doc.body.style.setProperty('background', 'none', 'important');
    const controls = doc.body.querySelector('[data-testid="incall_leave"]')?.parentElement
      ?.parentElement;
    if (controls) {
      controls.style.setProperty('position', 'absolute');
      controls.style.setProperty('visibility', 'hidden');
    }
  }

  /**
   * Answers one of the actions the app handles (see `HOST_ACTIONS`). The callback's result
   * is the answer; a callback that throws answers with the error.
   */
  public listenAction<T = Record<string, unknown>>(
    type: string,
    callback: (
      event: WidgetActionEvent<T>
    ) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>
  ) {
    const handler = (event: CustomEvent) => {
      event.preventDefault();
      const request = event.detail as WidgetMessage;
      Promise.resolve(callback(event as WidgetActionEvent<T>))
        .then((response) => this.call.reply(request, response ?? {}))
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.call.reply(request, { error: { message } });
        });
    };

    this.call.on(`action:${type}`, handler);
    return () => {
      this.call.off(`action:${type}`, handler);
    };
  }

  public listenEvent<T>(type: string, callback: (event: T) => void) {
    const handler = (event: CustomEvent) => callback(event.detail as T);
    this.call.on(type, handler);
    return () => {
      this.call.off(type, handler);
    };
  }
}
