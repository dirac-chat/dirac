import type { BackendClient, BackendError } from '../../../backend/client';
import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { ThemeKind } from '../../hooks/themePreference';
import { shellGivesDevices } from '../../host/ways';
import type { CallPreferences } from '../../state/callPreferences';
import {
  CallCapture,
  callCapture,
  keepLateScreensOut,
  offersScreenSharing,
  requestAndroidCapture,
  shellDecidesScreen,
} from '../../utils/captureGrant';
import { trimTrailingSlash } from '../../utils/common';
import { CallBridge } from './CallBridge';
import { CallControl, LEAVE, type RefusedDevices } from './CallControl';
import { CallErrorReason, CallTeardown } from './CallTeardown';
import { type CapturedDevice, followFrameDevices } from './frameDevices';
import { FrameJoins } from './FrameJoins';
import { startsVideo } from './startParams';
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

/**
 * What the app changes in the look of Element Call's page. It has buttons of
 * its own for what is in the footer, and presses those there: the footer is
 * out of sight, but keeps its size, by which Element Call lays out the tiles.
 * Once the call is on screen, what is behind the tiles is the app's own page.
 */
const IN_CALL = 'data-in-call';
const LOOK = `
[data-testid="footer-container"] { position: absolute !important; visibility: hidden !important; }
html[${IN_CALL}] body { background: none !important; }
`;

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
  /** The account as the backend names it, and as Matrix does. */
  account: string;
  userId: string;
  deviceId: string;
  homeserver: string;
  params: CallStartParams;
  media: CallPreferences;
  theme: ThemeKind;
  /** A phone call holds the call as the frame begins. */
  held?: boolean;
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

  /** Android has said which of the devices the call begins with it may have. */
  devicesKnown = false;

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

  private relayTold = false;

  /** Stops the devices the frame has. */
  private stopDevices: (() => void) | undefined;

  private dressed = false;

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
    this.control = new CallControl(media, this.call, this.iframe, {
      refused: params.refused,
      dismissed: params.dismissed,
      held: options.held,
      stopDevices: () => this.stopDevices?.(),
    });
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

  mediaChoices(): CallPreferences {
    return this.control.mediaChoices();
  }

  /** What the frame was refused and the user has not asked for again. */
  refusals(): RefusedDevices {
    return this.control.refusals();
  }

  /** The devices whose refusal the user has read. */
  dismissedDevices(): CapturedDevice[] {
    return this.control.dismissedDevices();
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

  /** Ends the call at once: it failed, or is between two tries, and nobody would answer. */
  close(): void {
    this.teardown.onClose();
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

  private address({ userId, deviceId, homeserver, params, media, theme }: CallEmbedOptions): URL {
    const base = trimTrailingSlash(import.meta.env.BASE_URL);
    const url = new URL(`${base}/public/element-call/index.html`, window.location.origin);
    url.search = new URLSearchParams({
      widgetId: WIDGET_ID,
      parentUrl: window.location.origin,
      roomId: this.roomId,
      userId,
      deviceId,
      baseUrl: homeserver,
      intent: CallEmbed.getIntent(
        params.dm,
        params.ongoing,
        startsVideo({ ...params, pref: media })
      ),
      skipLobby: 'true',
      confineToRoom: 'true',
      lang: 'en-EN',
      theme,
      // Not the gradient it has otherwise.
      background: 'solid',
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
      this.leaving = false;
      this.dress();
      this.onceInCall();
      this.changed();
    });
    call.on('action:im.vector.hangup', () => {
      joins.left();
      this.capture.hangUp();
      teardown.onHangup();
      this.leave();
    });
    call.on('action:set_always_on_screen', (event) => {
      if (event.detail.data?.value === false) teardown.onAlwaysOnScreenOff();
      // The one request whose answer says whether it was done.
      event.preventDefault();
      call.reply(event.detail, { success: true });
    });
    call.on('action:io.element.close', () => teardown.onClose());
    call.on('action:io.element.device_mute', (event: CustomEvent<ElementMediaStateDetail>) =>
      this.control.onMediaState(event)
    );
    window.addEventListener(
      'message',
      (event) => {
        const relay = relayUnreachable(event, this.iframe.contentWindow, window.location.origin);
        if (!relay || this.relayTold) return;
        this.relayTold = true;
        events.onRelayUnreachable(relay.port);
      },
      { signal: this.gone.signal }
    );
  }

  private async load(url: URL, media: CallPreferences, container: HTMLElement) {
    const { capture, gone, iframe } = this;
    await capture.ready;
    const wanted: CapturedDevice[] = [];
    // One that is held asks for them once it goes on.
    if (media.microphone && !this.control.held) wanted.push('audio');
    if (media.video && !this.control.held) wanted.push('video');
    const allowed = await this.allow(wanted);
    if (gone.signal.aborted) return;
    // The call starts with what it may have; the rest shows as off, and why.
    const missing = wanted.filter((device) => !allowed.includes(device));
    this.control.onCaptureAnswer(
      Object.fromEntries(missing.map((device) => [device, 'blocked' as const]))
    );
    this.devicesKnown = true;
    this.changed();
    const engineShares = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
    // A shell that decides, and does not say, shares nothing.
    const shellShares = capture.screen ?? (shellDecidesScreen() ? false : undefined);
    const shares = offersScreenSharing(engineShares, shellShares);
    if (!shares) url.searchParams.set('hideScreensharing', 'true');
    this.control.setScreenshareOffered(shares);

    iframe.addEventListener('load', () => this.loaded());
    // In the page first: Firefox would load a new frame's address into its blank window.
    container.append(iframe);
    iframe.src = url.href;
    this.teardown.start();
    this.comeUpTimer = setTimeout(
      () => this.events.onNotStarted({ message: 'the call did not come up' }),
      COME_UP_MS
    );
  }

  /** The devices Android lets the call have of those it asks for; it asks once for each. */
  private async allow(devices: CapturedDevice[]): Promise<CapturedDevice[]> {
    const asked = devices.filter((device) => !this.control.withholds(device));
    const allowed = await requestAndroidCapture(
      asked.includes('audio'),
      asked.includes('video'),
      this.gone.signal
    );
    return asked.filter((device) => allowed[device]);
  }

  private loaded() {
    const { page, capture } = this;
    // Some engines load a blank page into a new frame first.
    if (this.gone.signal.aborted || !page || page.URL === 'about:blank') return;
    capture.loaded();
    const devices = page.defaultView?.navigator.mediaDevices;
    keepLateScreensOut(devices, () => capture.ended);
    this.stopDevices = followFrameDevices(
      devices,
      (answers) => this.control.onCaptureAnswer(answers),
      shellGivesDevices(),
      (asked) => this.allow(asked),
      undefined,
      () => this.control.held
    );
    this.dress();
  }

  /** Fits Element Call's page into the app, as soon as it has loaded or joins, whichever is first. */
  private dress() {
    const { page } = this;
    if (this.dressed || !page?.head) return;
    this.dressed = true;
    const style = page.createElement('style');
    style.textContent = LOOK;
    page.head.append(style);
  }

  /** Element Call says that it joined before its page shows the call, and what there is to press. */
  private onceInCall() {
    const { page, gone } = this;
    if (!page) return;
    const look = (_: unknown, waiting: MutationObserver) => {
      if (!page.querySelector(LEAVE)) return;
      waiting.disconnect();
      page.documentElement.setAttribute(IN_CALL, '');
      this.control.startObserving();
    };
    const observer = new MutationObserver(look);
    observer.observe(page, { childList: true, subtree: true });
    gone.signal.addEventListener('abort', () => observer.disconnect());
    look(undefined, observer);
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
      // It leaves no more: it stays, with its error.
      this.leaving = false;
      this.joins.failed = true;
      this.capture.onError();
      this.control.setFailed();
    }
    this.events.onError();
    this.changed();
  }

  private changed() {
    this.listeners.forEach((listener) => listener());
  }
}
