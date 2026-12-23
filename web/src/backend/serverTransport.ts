import type { Transport } from './client';
import type { Down, FileRef, Up } from './protocol.gen';
import { RAW_PARTS, stageInParts } from './tauriTransport';
import { SERVER_BASE, serverHostAvailable } from './serverHost';

/**
 * The transport of a page served by a Dirac server (`backend/host-server`):
 * the backend runs on the server, every account syncing whether or not a
 * tab is open, and the page talks to it over a WebSocket. Each tab is a
 * connection of its own to the one backend.
 *
 * A message from the page is one text frame; the server's come in arrays,
 * one per frame. The socket is checked with `ping` frames, outside the
 * protocol, and opened again whenever it drops: what was queued meanwhile
 * goes out then, a request that was on its way is answered with a network
 * error (it may or may not have been done), and the client opens every
 * stream again, each starting over with a fresh snapshot (`onReattached`).
 */

export { SERVER_BASE, serverHostAvailable };

/** How often the page asks whether the socket still answers. */
const PING_EVERY_MS = 15_000;
/** How long an answer to it may take before the socket counts as dead. */
const PONG_WITHIN_MS = 10_000;
/**
 * How long the socket may take to open, and the server to say whether it
 * knows this browser. Over a link that died in the computer's sleep, or a
 * network that swallows what it is sent, neither ends by itself for minutes.
 */
const ANSWER_WITHIN_MS = 15_000;
/**
 * How often an open page asks after its session. A sign-in never ends by
 * time; the answer gives the browser the cookie again when it is due, so
 * that a tab left open never reaches the browser's own cap on a cookie's
 * life (about 400 days).
 */
const KEEP_SESSION_EVERY_MS = 6 * 60 * 60 * 1000;
/** The waits between attempts to open the socket again, the last repeated. */
const RETRY_MS = [250, 1_000, 2_000, 4_000, 8_000];

export type ServerConnection = 'open' | 'lost';

export type ServerTransportOptions = {
  /** The socket's address; the page's own server by default. */
  url?: string;
  /** Hears when the socket opens and when it is lost. */
  onConnection?: (state: ServerConnection) => void;
  /** Called after the socket opened again, once the client reattached. */
  onReconnected?: () => void;
  /** Called when the server no longer knows this browser: it signs in again. */
  onSignedOut?: () => void;
  /** Stands in for the browser's socket and timers (tests). */
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
  keepSessionEveryMs?: number;
};

const LOST: Down['t'] = 'res';

export class ServerTransport implements Transport {
  // eslint-disable-next-line class-methods-use-this
  onMessage: (down: Down) => void = () => undefined;

  onReattached?: () => void;

  private socket: WebSocket | undefined;

  /** Messages that wait for the socket to open. */
  private queue: Up[] = [];

  /** Requests sent on the open socket and not yet answered. */
  private readonly inFlight = new Set<number>();

  private attempts = 0;

  private everOpened = false;

  private closed = false;

  private pingTimer: ReturnType<typeof setInterval> | undefined;

  private pongTimer: ReturnType<typeof setTimeout> | undefined;

  private openTimer: ReturnType<typeof setTimeout> | undefined;

  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  private keepTimer: ReturnType<typeof setInterval> | undefined;

  private readonly options: ServerTransportOptions;

  constructor(options: ServerTransportOptions = {}) {
    this.options = options;
    this.keepTimer = setInterval(() => {
      this.checkSignedIn();
    }, options.keepSessionEveryMs ?? KEEP_SESSION_EVERY_MS);
    this.connect();
  }

  private url(): string {
    if (this.options.url) return this.options.url;
    const { protocol, host } = window.location;
    return `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}${SERVER_BASE}/ws`;
  }

  private connect() {
    if (this.closed) return;
    const Impl = this.options.WebSocketImpl ?? WebSocket;
    const socket = new Impl(this.url());
    this.socket = socket;
    clearTimeout(this.openTimer);
    this.openTimer = setTimeout(() => {
      if (this.socket !== socket) return;
      this.lost();
      socket.close();
    }, ANSWER_WITHIN_MS);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      clearTimeout(this.openTimer);
      const again = this.everOpened;
      this.everOpened = true;
      this.attempts = 0;
      this.startPinging(socket);
      this.options.onConnection?.('open');
      if (again) {
        // Whatever the lost connection had open is gone on the server:
        // queued streams are opened again by the client with the rest,
        // and a queued answer belongs to a question nobody waits for.
        this.queue = this.queue.filter((up) => up.t === 'req');
        this.onReattached?.();
      }
      this.flush();
      if (again) this.options.onReconnected?.();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      this.heard();
      if (typeof event.data !== 'string' || event.data === 'pong') return;
      let batch: Down[];
      try {
        batch = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!Array.isArray(batch)) return;
      batch.forEach((down) => {
        if (down.t === 'res') this.inFlight.delete(down.id);
        this.onMessage(down);
      });
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.lost();
    };
  }

  private startPinging(socket: WebSocket) {
    this.stopPinging();
    this.pingTimer = setInterval(() => {
      if (socket.readyState !== 1) return;
      socket.send('ping');
      if (this.pongTimer === undefined) {
        this.pongTimer = setTimeout(() => {
          // No word for too long: the link died without closing.
          if (this.socket === socket) {
            socket.close();
            this.lost();
          }
        }, PONG_WITHIN_MS);
      }
    }, PING_EVERY_MS);
  }

  private stopPinging() {
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    this.pingTimer = undefined;
    this.pongTimer = undefined;
  }

  private heard() {
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
  }

  /** The socket is gone: answer what was on its way, and open it again. */
  private lost() {
    this.socket = undefined;
    clearTimeout(this.openTimer);
    this.stopPinging();
    const unanswered = Array.from(this.inFlight);
    this.inFlight.clear();
    unanswered.forEach((id) =>
      this.onMessage({
        t: LOST,
        id,
        ok: false,
        error: {
          code: 'network',
          message: 'The connection to the Dirac server was lost. It may or may not have been done.',
        },
      } as Down)
    );
    if (this.closed) return;
    if (this.everOpened) this.options.onConnection?.('lost');
    const wait = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)];
    this.attempts += 1;
    this.retryTimer = setTimeout(() => {
      this.checkSignedIn().then((signedIn) => {
        if (!signedIn) {
          this.options.onSignedOut?.();
          return;
        }
        this.connect();
      });
    }, wait);
  }

  /**
   * Whether the server still knows this browser. A server that cannot be
   * reached counts as knowing it: the socket is tried again.
   */
  private async checkSignedIn(): Promise<boolean> {
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), ANSWER_WITHIN_MS);
    try {
      const fetchImpl = this.options.fetchImpl ?? fetch;
      const response = await fetchImpl(`${SERVER_BASE}/session`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: late.signal,
      });
      return response.status !== 401;
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  send(up: Up): void {
    this.queue.push(up);
    this.flush();
  }

  private flush() {
    const { socket } = this;
    if (!socket || socket.readyState !== 1) return;
    const { queue } = this;
    this.queue = [];
    queue.forEach((up) => {
      if (up.t === 'req') this.inFlight.add(up.id);
      socket.send(JSON.stringify(up));
    });
  }

  forget(id: number): void {
    this.queue = this.queue.filter((up) => up.t !== 'req' || up.id !== id);
    this.inFlight.delete(id);
  }

  // One backend serves every account, so the account does not matter here.
  // eslint-disable-next-line class-methods-use-this
  stage(_account: string | undefined, file: Blob): Promise<FileRef> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const call = async <T>(
      _command: string,
      data: unknown,
      options?: { headers?: Record<string, string> }
    ): Promise<T> => {
      const response = await fetchImpl(`${SERVER_BASE}/stage`, {
        method: 'POST',
        body: data as BodyInit,
        headers: options?.headers,
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error(await response.text());
      return (await response.json()) as T;
    };
    return stageInParts(call as Parameters<typeof stageInParts>[0], file, RAW_PARTS, (id) =>
      this.discardStaged(id)
    );
  }

  discard(_account: string | undefined, file: FileRef): void {
    this.discardStaged(file.id);
  }

  /**
   * Drops a file handed to the server that no command took, finished or
   * not: one the page gave up on. A file a command took is gone already,
   * and naming it does nothing.
   */
  private discardStaged(id: string): void {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    fetchImpl(`${SERVER_BASE}/discard`, {
      method: 'POST',
      body: JSON.stringify({ id }),
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
    }).catch(() => undefined);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.openTimer);
    clearTimeout(this.retryTimer);
    clearInterval(this.keepTimer);
    this.stopPinging();
    const { socket } = this;
    this.socket = undefined;
    socket?.close();
  }
}
