import type { BackendClient, BackendError } from '../../../backend/client';
import type { CallUpdate, RingRef } from '../../../backend/protocol.gen';
import { picturesHeldNow } from '../../state/hooks/picturesHeld';

/**
 * The message bridge between Element Call's iframe and the backend's widget
 * driver. Element Call speaks the widget API with `postMessage`; the driver,
 * in the backend, does the Matrix side. The bridge relays the widget's
 * messages both ways without reading them, except:
 *
 * - the actions the app itself answers (`HOST_ACTIONS`): joining, hanging up,
 *   closing, muting and staying on screen. Listeners hear them as
 *   `action:<name>` events and answer with `reply`; one nobody claims is
 *   acknowledged with an empty answer.
 * - requests the app sends the widget itself (`send`), whose answers stay
 *   here.
 *
 * It also watches what goes through, to tell when the call connected: the
 * driver's success answer to the widget's own call membership, which
 * Element Call sends once it has a token for the SFU.
 */

export type WidgetMessage = {
  api: 'fromWidget' | 'toWidget';
  widgetId: string;
  requestId: string;
  action: string;
  data: Record<string, unknown>;
  response?: Record<string, unknown>;
};

/** The request an `action:<name>` listener hears. */
export type WidgetActionEvent<T = Record<string, unknown>> = CustomEvent<
  Omit<WidgetMessage, 'data'> & { data: T }
>;

/** What Element Call asks of the app rather than of Matrix. */
export const HOST_ACTIONS = new Set([
  'io.element.join',
  'im.vector.hangup',
  'io.element.close',
  'io.element.device_mute',
  'set_always_on_screen',
]);

/** With which Element Call fetches a file of the homeserver: people's pictures. */
const DOWNLOAD_ACTION = 'org.matrix.msc4039.download_file';

const MEMBERSHIP_TYPES = new Set([
  'org.matrix.msc3401.call.member',
  'org.matrix.msc4143.rtc.member',
]);

/** Whether a widget request sends a call membership that joins (a leave has no content). */
export const isJoinMembershipSend = (message: WidgetMessage): boolean => {
  if (message.api !== 'fromWidget' || message.action !== 'send_event') return false;
  const { type, content, delay } = message.data as {
    type?: unknown;
    content?: unknown;
    delay?: unknown;
  };
  // A delayed membership is the leave the homeserver sends if the app dies.
  if (delay !== undefined) return false;
  return (
    typeof type === 'string' &&
    MEMBERSHIP_TYPES.has(type) &&
    typeof content === 'object' &&
    content !== null &&
    Object.keys(content).length > 0
  );
};

const isWidgetMessage = (data: unknown): data is WidgetMessage =>
  typeof data === 'object' &&
  data !== null &&
  typeof (data as WidgetMessage).api === 'string' &&
  typeof (data as WidgetMessage).requestId === 'string' &&
  typeof (data as WidgetMessage).action === 'string';

/** The prefix of the request IDs the app itself sends the widget. */
const OWN_PREFIX = 'dirac-';

/**
 * The most the widget may send before the driver runs, in messages and in
 * characters: what Element Call sends then is a handful of short ones.
 */
const EARLY_MESSAGES = 64;
const EARLY_CHARS = 256 * 1024;

/** How long the widget has to answer a request of the app's. */
const ANSWER_PATIENCE_MS = 10_000;

export type CallBridgeOptions = {
  client: BackendClient;
  account: string;
  roomId: string;
  widgetId: string;
  url: string;
  /** The ring the call answers, if it answers one. */
  answering?: RingRef;
  /** The press of Answer the call comes from, if it answers a ring. */
  launch?: string;
  iframe: HTMLIFrameElement;
  /** Called once the call joined: Matrix took the widget's membership. */
  onConnected?: () => void;
};

type Pending = {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class CallBridge extends EventTarget {
  readonly roomId: string;

  /** The account the call is of. */
  readonly account: string;

  private readonly options: CallBridgeOptions;

  private readonly origin = window.location.origin;

  private callId: string | undefined;

  /** The widget's messages that came before the driver ran. */
  private early: string[] = [];

  private earlyChars = 0;

  private readonly pending = new Map<string, Pending>();

  private nextId = 1;

  /** Request IDs of the widget's sends of its joining membership. */
  private readonly joining = new Set<string>();

  private readyState = false;

  private preparingErrorState: BackendError | undefined;

  private stopped = false;

  private readonly unsubscribe: () => void;

  private readonly onWindowMessage = (event: MessageEvent) => this.fromWidget(event);

  constructor(options: CallBridgeOptions) {
    super();
    this.options = options;
    this.roomId = options.roomId;
    this.account = options.account;
    window.addEventListener('message', this.onWindowMessage);
    this.unsubscribe = options.client.subscribe(
      'call',
      {
        roomId: options.roomId,
        widgetId: options.widgetId,
        url: options.url,
        ...(options.answering ? { answering: options.answering } : {}),
        ...(options.launch ? { launch: options.launch } : {}),
      },
      options.account,
      {
        snapshot: (update) => this.fromDriver(update),
        diff: () => undefined,
        end: (error) => this.ended(error),
      }
    );
  }

  /** Whether the driver has told the widget what it may do. */
  /**
   * Why the call ended before the widget was ready, if it did: kept for a
   * listener that comes after, as `ready` is.
   */
  get preparingError(): BackendError | undefined {
    return this.preparingErrorState;
  }

  get ready(): boolean {
    return this.readyState;
  }

  /** Lets go of the widget and ends the call's Matrix side. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    window.removeEventListener('message', this.onWindowMessage);
    this.unsubscribe();
    this.pending.forEach((pending) => {
      clearTimeout(pending.timer);
      pending.reject(new Error('the call is over'));
    });
    this.pending.clear();
  }

  /** Listens to an event: `action:<name>` for host actions, `ready`, `error:preparing`. */
  on(type: string, listener: (event: CustomEvent) => void): void {
    this.addEventListener(type, listener as EventListener);
  }

  off(type: string, listener: (event: CustomEvent) => void): void {
    this.removeEventListener(type, listener as EventListener);
  }

  /** Sends the widget a request of the app's and resolves to its answer. */
  send(action: string, data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = `${OWN_PREFIX}${this.nextId}`;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      if (this.stopped) {
        reject(new Error('the call is over'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`the call did not answer ${action}`));
      }, ANSWER_PATIENCE_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      this.post({ api: 'toWidget', widgetId: this.options.widgetId, requestId, action, data });
    });
  }

  /** Answers a request of the widget's. */
  reply(request: WidgetMessage, response: Record<string, unknown>): void {
    this.post({ ...request, response });
  }

  private post(message: WidgetMessage) {
    if (this.stopped) return;
    this.options.iframe.contentWindow?.postMessage(message, this.origin);
  }

  private fromWidget(event: MessageEvent) {
    if (this.stopped) return;
    const { iframe, widgetId } = this.options;
    if (event.source !== iframe.contentWindow || event.origin !== this.origin) return;
    const message = event.data;
    if (!isWidgetMessage(message) || message.widgetId !== widgetId) return;

    if (message.api === 'toWidget') {
      // An answer to a request: one of the app's, or one of the driver's.
      const pending = this.pending.get(message.requestId);
      if (pending) {
        this.pending.delete(message.requestId);
        clearTimeout(pending.timer);
        pending.resolve(message.response ?? {});
        return;
      }
      this.toDriver(message);
      return;
    }

    if (HOST_ACTIONS.has(message.action)) {
      const actionEvent = new CustomEvent(`action:${message.action}`, {
        detail: message,
        cancelable: true,
      });
      this.dispatchEvent(actionEvent);
      // A listener that claims the action answers it.
      if (!actionEvent.defaultPrevented) this.reply(message, {});
      return;
    }
    // The people's pictures it asks for: without one it shows their initials.
    if (message.action === DOWNLOAD_ACTION && picturesHeldNow()) {
      this.reply(message, { error: { message: 'pictures do not load by themselves here' } });
      return;
    }
    // Only a join that went on to the driver can connect the call.
    if (this.toDriver(message) && isJoinMembershipSend(message)) {
      this.joining.add(message.requestId);
    }
  }

  /** Passes a message on to the driver, or keeps it until the call starts. False when it was refused. */
  private toDriver(message: WidgetMessage): boolean {
    const text = JSON.stringify(message);
    if (this.callId === undefined) {
      if (this.early.length >= EARLY_MESSAGES || this.earlyChars + text.length > EARLY_CHARS) {
        // Refused instead of kept: a request is told so, an answer dropped.
        if (message.api === 'fromWidget') {
          this.reply(message, { error: { message: 'the call has not started yet' } });
        }
        return false;
      }
      this.early.push(text);
      this.earlyChars += text.length;
      return true;
    }
    this.options.client
      .request('call.fromWidget', { callId: this.callId, message: text }, this.options.account)
      .catch(() => undefined);
    return true;
  }

  private fromDriver(update: CallUpdate) {
    if (this.stopped) return;
    if (update.t === 'started') {
      this.callId = update.callId;
      this.earlyChars = 0;
      this.early.splice(0).forEach((text) => {
        this.options.client
          .request(
            'call.fromWidget',
            { callId: update.callId, message: text },
            this.options.account
          )
          .catch(() => undefined);
      });
      return;
    }
    let message: WidgetMessage;
    try {
      message = JSON.parse(update.message);
    } catch {
      return;
    }
    if (message.api === 'fromWidget' && this.joining.delete(message.requestId)) {
      const response = message.response as { error?: unknown } | undefined;
      if (response && !response.error) this.options.onConnected?.();
    }
    if (
      message.api === 'toWidget' &&
      message.action === 'notify_capabilities' &&
      !this.readyState
    ) {
      this.readyState = true;
      this.dispatchEvent(new CustomEvent('ready'));
    }
    this.options.iframe.contentWindow?.postMessage(message, this.origin);
  }

  private ended(error: BackendError) {
    if (this.stopped) return;
    if (!this.readyState) {
      this.preparingErrorState = error;
      this.dispatchEvent(new CustomEvent('error:preparing', { detail: error }));
    } else {
      this.dispatchEvent(new CustomEvent('error:driver', { detail: error }));
    }
  }
}
