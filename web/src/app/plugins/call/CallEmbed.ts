import type { BackendClient, BackendError } from '../../../backend/client';
import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { ThemeKind } from '../../hooks/themePreference';
import {
  CallCapture,
  callCapture,
  keepLateScreensOut,
  offersScreenSharing,
  requestAndroidCapture,
} from '../../utils/captureGrant';
import { trimTrailingSlash } from '../../utils/common';
import { CallBridge } from './CallBridge';
import { CallControl } from './CallControl';
import { CallControlState } from './CallControlState';
import { CallErrorReason, CallTeardown } from './CallTeardown';
import { FrameJoins } from './FrameJoins';
import { ElementCallIntent, ElementMediaStateDetail } from './types';

const WIDGET_ID = 'call-embed';

/** How long Element Call may take to load and agree with the backend on what it may do. */
const COME_UP_MS = 15_000;

/** What of the error Element Call shows is repeated in the app. */
const ERROR_TITLE_CHARS = 160;

/** The log Element Call keeps in the browser's storage of the app's origin. */
const LOG_DATABASE = 'logs-element-call';

export const deleteCallLogs = (): void => {
  try {
    indexedDB.deleteDatabase(LOG_DATABASE);
  } catch {
    // Without IndexedDB there is no log.
  }
};

/** What the relay's script in the frame says when this device cannot reach the relay. */
const RELAY_UNREACHABLE = 'dirac-call-relay-unreachable';

/**
 * Reads that message, from the frame of the call itself only; the port it
 * names is shown, so it counts only when it can be one.
 */
export const relayUnreachable = (
  event: Pick<MessageEvent, 'data' | 'source' | 'origin'>,
  frame: MessageEventSource | null,
  origin: string
): { port?: number } | undefined => {
  if (!frame || event.source !== frame || event.origin !== origin) return undefined;
  if (typeof event.data !== 'object' || event.data === null) return undefined;
  const { type, port } = event.data as Record<string, unknown>;
  if (type !== RELAY_UNREACHABLE) return undefined;
  const real = typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65_536;
  return real ? { port } : {};
};

/** What the call's frame tells the one who made it. */
type CallEmbedEvents = {
  /** It connected: the account is in the call. */
  onConnected: () => void;
  /** Its error changed; `embed.error` says to what. */
  onError: () => void;
  /** Nothing came of it: the backend refused, or Element Call did not come up. */
  onNotStarted: (error: Partial<BackendError>) => void;
  /** The backend's side of the call ended by itself. */
  onCutOff: (error: Partial<BackendError>) => void;
  /** Its error page was asked to try again, which takes a new frame. */
  onReconnect: () => void;
  onRelayUnreachable: (port?: number) => void;
  /** It is over, and the frame may go. */
  onClosed: () => void;
};

type CallEmbedOptions = {
  client: BackendClient;
  account: string;
  deviceId: string;
  homeserver: string;
  params: CallStartParams;
  media: CallControlState;
  theme: ThemeKind;
  /** Where the frame lives: moving it in the page would load the call anew. */
  container: HTMLElement;
  events: CallEmbedEvents;
};

/** One frame with Element Call in it, from the press that starts it until it is gone. */
export class CallEmbed {
  readonly roomId: string;

  readonly account: string;

  readonly control: CallControl;

  readonly call: CallBridge;

  connected = false;

  /** The call is ending, by the user's hand or Element Call's. */
  leaving = false;

  private readonly iframe: HTMLIFrameElement;

  private readonly events: CallEmbedEvents;

  private readonly capture: CallCapture;

  private readonly teardown: CallTeardown;

  private readonly joins = new FrameJoins();

  private readonly gone = new AbortController();

  private readonly listeners = new Set<() => void>();

  private comeUpTimer: ReturnType<typeof setTimeout> | undefined;

  private theme: ThemeKind;

  private shownTheme: ThemeKind;

  private title: string | undefined;

  private reconnecting = false;

  static getIntent(dm: boolean, ongoing: boolean, video: boolean): ElementCallIntent {
    const act = ongoing ? 'JoinExisting' : 'StartCall';
    return ElementCallIntent[`${act}${dm ? 'DM' : ''}${video ? '' : 'Voice'}`];
  }

  static getIframe(): HTMLIFrameElement {
    const iframe = document.createElement('iframe');
    iframe.title = 'Call Embed';
    iframe.allow =
      'microphone; camera; display-capture; autoplay; fullscreen; speaker-selection; screen-wake-lock';
    // No dialogs of the browser, no downloads, and no way out of the frame: Element
    // Call uses none of them. Its links open in a new tab.
    iframe.sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups';
    Object.assign(iframe.style, {
      display: 'block',
      width: '100%',
      height: '100%',
      border: 'none',
      // Element Call's own root is `normal`: with another one the browser
      // would paint a canvas behind it.
      colorScheme: 'normal',
    });
    return iframe;
  }

  constructor(options: CallEmbedOptions) {
    const { client, account, params, media, events } = options;
    this.roomId = params.room.roomId;
    this.account = account;
    this.events = events;
    this.theme = options.theme;
    this.shownTheme = options.theme;

    this.iframe = CallEmbed.getIframe();
    this.capture = callCapture();
    this.teardown = new CallTeardown(events.onClosed, () => this.errorChanged());

    const url = this.address(options);
    this.call = new CallBridge({
      client,
      account,
      roomId: this.roomId,
      widgetId: WIDGET_ID,
      url: url.href,
      answering: params.answering,
      launch: params.launch,
      iframe: this.iframe,
      onConnected: () => {
        this.connected = true;
        this.teardown.onConnected();
        events.onConnected();
        this.changed();
      },
    });
    this.control = new CallControl(media, this.call, this.iframe);
    this.listen();
    this.load(url, media, options.container);
  }

  get error(): CallErrorReason | undefined {
    return this.teardown.error;
  }

  /** What Element Call's error page is headed with, where it shows one. */
  get errorTitle(): string | undefined {
    return this.error && this.title;
  }

  /** Element Call is in the call, as far as it says itself: its screen may show. */
  get joined(): boolean {
    return this.joins.joined;
  }

  /** The user pressed End, and Element Call is saying goodbye. */
  get hungUp(): boolean {
    return this.joins.hungUp;
  }

  /** Element Call's page, once it is there. */
  get page(): Document | null {
    return this.iframe.contentDocument;
  }

  mediaChoices(): CallControlState {
    return this.control.mediaChoices();
  }

  /** Hears once why the call could not start, also when it was refused before. */
  onPreparingError(listener: (error: BackendError) => void): () => void {
    const { call } = this;
    const hear = (event: CustomEvent) => listener(event.detail);
    call.on('error:preparing', hear);
    let over = false;
    const early = call.preparingError;
    if (early) {
      queueMicrotask(() => {
        if (!over) listener(early);
      });
    }
    return () => {
      over = true;
      call.off('error:preparing', hear);
    };
  }

  onStateChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setTheme(theme: ThemeKind): void {
    this.theme = theme;
    if (!this.call.ready || theme === this.shownTheme) return;
    this.shownTheme = theme;
    this.call.send('theme_change', { name: theme }).catch(() => undefined);
  }

  /**
   * The user ends the call. Element Call says goodbye first; one that is not
   * in the call yet, or failed, has nobody to say it to.
   */
  async hangup(): Promise<void> {
    if (this.joins.hungUp) return;
    if (!this.joined || this.error) {
      this.teardown.onClose();
      return;
    }
    this.joins.hungUp = true;
    this.capture.hangUp();
    this.teardown.onHangupRequested();
    this.leave();
    await this.call.send('im.vector.hangup', {}).catch(() => undefined);
  }

  /** Removes the call. Nothing of it does anything after that. */
  dispose(): void {
    if (this.gone.signal.aborted) return;
    this.gone.abort();
    clearTimeout(this.comeUpTimer);
    this.teardown.dispose();
    this.control.dispose();
    this.call.stop();
    this.capture.dispose();
    this.iframe.remove();
    deleteCallLogs();
  }

  private address({ account, deviceId, homeserver, params, media, theme }: CallEmbedOptions): URL {
    const base = trimTrailingSlash(import.meta.env.BASE_URL);
    const url = new URL(`${base}/public/element-call/index.html`, window.location.origin);
    url.search = new URLSearchParams({
      widgetId: WIDGET_ID,
      parentUrl: window.location.origin,
      roomId: this.roomId,
      userId: account,
      deviceId,
      baseUrl: homeserver,
      intent: CallEmbed.getIntent(params.dm, params.ongoing, media.video),
      skipLobby: 'true',
      header: 'none',
      lang: 'en',
      theme,
    }).toString();
    return url;
  }

  private listen() {
    const { call, joins, teardown, events } = this;
    // A frame that failed stays for its error page, or for the next try, though
    // the backend lets go of it.
    this.onPreparingError((error) => {
      if (!this.error) events.onNotStarted(error);
    });
    call.on('error:driver', ({ detail }) => {
      // Nobody is left to say goodbye to.
      if (joins.hungUp) teardown.onClose();
      else if (!this.error || detail.code === 'bad_request') events.onCutOff(detail);
    });
    call.on('ready', () => {
      clearTimeout(this.comeUpTimer);
      this.setTheme(this.theme);
    });
    call.on('action:io.element.join', () => {
      const meaning = joins.join();
      if (meaning === 'reconnect' && !this.reconnecting) {
        // Once: this frame gives way to the new one.
        this.reconnecting = true;
        events.onReconnect();
      }
      if (meaning !== 'join') return;
      teardown.onJoin();
      this.changed();
    });
    call.on('action:im.vector.hangup', () => {
      joins.left();
      this.capture.hangUp();
      teardown.onHangup();
      this.leave();
    });
    call.on('action:set_always_on_screen', ({ detail }) => {
      if (detail.data?.value === false) teardown.onAlwaysOnScreenOff();
    });
    call.on('action:io.element.close', () => teardown.onClose());
    call.on('action:io.element.device_mute', (event: CustomEvent<ElementMediaStateDetail>) =>
      this.control.onMediaState(event)
    );
    window.addEventListener(
      'message',
      (event) => {
        const relay = relayUnreachable(event, this.iframe.contentWindow, window.location.origin);
        if (relay) events.onRelayUnreachable(relay.port);
      },
      { signal: this.gone.signal }
    );
  }

  private async load(url: URL, media: CallControlState, container: HTMLElement) {
    const { capture, gone, iframe } = this;
    await capture.ready;
    const allowed = await requestAndroidCapture(media.microphone, media.video, gone.signal);
    if (gone.signal.aborted) return;
    if (!allowed) {
      this.teardown.onPermissionDenied();
      return;
    }
    const engineShares = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    const shares = offersScreenSharing(engineShares, capture.screen);
    if (!shares) url.searchParams.set('hideScreensharing', 'true');
    this.control.setScreenshareOffered(shares);

    iframe.addEventListener('load', () => this.loaded());
    iframe.src = url.href;
    container.append(iframe);
    this.teardown.start();
    this.comeUpTimer = setTimeout(
      () => this.events.onNotStarted({ message: 'the call did not come up' }),
      COME_UP_MS
    );
  }

  private loaded() {
    if (this.gone.signal.aborted) return;
    const { page, capture } = this;
    capture.loaded();
    keepLateScreensOut(page?.defaultView?.navigator.mediaDevices, () => capture.ended);
    // The app has buttons of its own for what is in Element Call's footer, and
    // presses those there.
    const style = page?.createElement('style');
    if (style) {
      style.textContent = '[data-testid="footer-container"] { display: none !important; }';
      page?.head?.append(style);
    }
    this.control.startObserving();
  }

  private leave() {
    this.leaving = true;
    this.control.setLeaving();
    this.changed();
  }

  private errorChanged() {
    if (this.error) {
      clearTimeout(this.comeUpTimer);
      const title = this.page?.querySelector('h1')?.textContent?.slice(0, ERROR_TITLE_CHARS);
      this.title = title?.trim() || undefined;
      this.joins.failed = true;
      this.capture.onError();
      this.control.setLeaving();
    }
    this.events.onError();
    this.changed();
  }

  private changed() {
    this.listeners.forEach((listener) => listener());
  }
}
