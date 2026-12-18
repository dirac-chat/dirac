import { invoke } from '@tauri-apps/api/core';
import { setBridgeFault, setNativeAway } from './bridgeHealth';
import { isHostFile } from './hostFile';
import type { Transport } from './client';
import type { Down, FileRef, Up } from './protocol.gen';
import { diagnostics } from '../app/utils/diagnostics';

/**
 * The transport of the desktop and mobile apps. The backend runs natively in
 * the app's process (`backend/host-tauri`). Messages go to it in numbered
 * batches through one command, and the page takes the backend's numbered
 * messages under the media scheme (`/link/take`, `backend/host-tauri/src/
 * link.rs`). Each side keeps what it sent until the other says it has it,
 * and asks again for what it has not heard of: a lost call, answer or
 * request is made good, nothing arrives twice, and no command is run twice.
 */

const PLUGIN = 'plugin:dirac-host-tauri';

type Invoke = typeof invoke;

/** How one part of a file travels: its bytes, or what stands for them. */
export type PartEncoding = {
  /** The most bytes of the file in one call. */
  size: number;
  encode: (part: Blob) => Promise<Uint8Array | { base64: string }>;
};

/** Raw bytes, where calls carry them as they are (desktop). */
export const RAW_PARTS: PartEncoding = {
  size: 8 * 1024 * 1024,
  encode: async (part) => new Uint8Array(await part.arrayBuffer()),
};

/** A part as base64, read natively by the webview. */
const base64Of = (part: Blob): Promise<{ base64: string }> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve({ base64: url.slice(url.indexOf(',') + 1) });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(part);
  });

/**
 * Base64, where the webview sends every call as JSON (Android), which would
 * otherwise turn each byte into a number in an array.
 */
export const BASE64_PARTS: PartEncoding = {
  size: 2 * 1024 * 1024,
  encode: base64Of,
};

/** How this webview's calls carry a file. */
const partEncoding = (): PartEncoding =>
  typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent)
    ? BASE64_PARTS
    : RAW_PARTS;

/**
 * Hands a file to the backend in parts, in order. A file the user picked is
 * read from disk a part at a time, so a large one never sits in the page
 * whole. The first call starts the file, and says how large the whole is
 * when more follows, so that the host holds it in one allocation of that
 * size; each later call names it, and every call but the last says that
 * more follows. When a part fails, `discard` is told the ID of the file
 * begun, which the host still holds.
 */
export const stageInParts = async (
  call: Invoke,
  file: Blob,
  encoding: PartEncoding,
  discard?: (id: string) => void
): Promise<FileRef> => {
  let id: string | undefined;
  let offset = 0;
  try {
    do {
      const end = Math.min(offset + encoding.size, file.size);
      // eslint-disable-next-line no-await-in-loop
      const data = await encoding.encode(file.slice(offset, end));
      const headers: Record<string, string> = {};
      if (id !== undefined) headers['Dirac-Stage-Id'] = id;
      if (end < file.size) {
        headers['Dirac-Stage-More'] = '1';
        if (id === undefined) headers['Dirac-Stage-Size'] = String(file.size);
      }
      // eslint-disable-next-line no-await-in-loop
      const ref: FileRef = await call<FileRef>(`${PLUGIN}|stage`, data, { headers });
      id = ref.id;
      offset = end;
    } while (offset < file.size);
  } catch (error) {
    if (id !== undefined) discard?.(id);
    throw error;
  }
  return { id };
};

/**
 * Drops a file handed to the backend of the desktop or mobile app that no
 * command took, finished or not: one the page gave up on. A file a command
 * took is gone already, and naming it does nothing.
 */
export const discardStaged = (call: Invoke, id: string): void => {
  call(`${PLUGIN}|discard`, { id }).catch(() => undefined);
};

/**
 * Hands a file to the backend: a file shared to the app ({@link HostFile})
 * by the ID of its copy, which the backend reads and deletes, so that its
 * bytes never go through the page; any other file in parts. A shared file
 * whose copy is gone fails, since the page holds nothing of it.
 */
export const stageFile = async (
  call: Invoke,
  file: Blob,
  encoding: PartEncoding = RAW_PARTS
): Promise<FileRef> => {
  if (isHostFile(file) && file.whole) {
    try {
      return await call<FileRef>(`${PLUGIN}|stage_share`, { share: file.share });
    } catch {
      throw new Error(`${file.name} is no longer on the device: share it again`);
    }
  }
  return stageInParts(call, file, encoding, (id) => discardStaged(call, id));
};

/**
 * Hands a file to the backend of the desktop or mobile app: a shared file
 * from its copy, any other in parts.
 */
export const stageNative = (file: Blob): Promise<FileRef> =>
  stageFile(invoke, file, partEncoding());

/** Drops a file handed to the backend of the app that no command took. */
export const discardNative = (ref: FileRef): void => discardStaged(invoke, ref.id);

/** Whether the page runs in the desktop or mobile app. */
export const nativeHostAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  !!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

/**
 * How long a request for messages may take: the host answers within 25 s
 * on Android, 50 s elsewhere (`link.rs`, `WAIT`).
 */
export const TAKE_DEADLINE_MS = 65_000;

/** How long a batch may go unacknowledged before it is sent again, at first. */
export const RESEND_MS = 4_000;

/** The longest wait between two sendings of the same batch. */
const RESEND_MAX_MS = 30_000;

/** The longest wait before asking again for messages after a failed request. */
const RETAKE_MAX_MS = 2_000;

/** What `connect` answers (`Linked` in `backend/host-tauri`). */
type Link = { connection: number; key: string };

/** An answer to a request for messages (`link.rs`, `Taken::Messages`). */
type Taken = { first: number; up: number; downs: Down[]; away?: boolean };

/** A batch on its way to the backend. */
type Batch = {
  number: number;
  messages: Up[];
  /** How many times it was sent. */
  sendings: number;
  timer?: ReturnType<typeof setTimeout>;
  cancel?: () => void;
};

export type TauriTransportOptions = {
  /** Called when the backend could not start or the window could not attach. */
  onFatal?: (error: string) => void;
  /** Tests: the calls into the app, the page's fetch, the media scheme's base and times. */
  invoke?: Invoke;
  fetch?: typeof fetch;
  base?: string;
  resendMs?: number;
  takeDeadlineMs?: number;
  retakeMaxMs?: number;
  /**
   * Whether the page stops asking for messages while it is hidden, unless a
   * command waits for its answer or a call is on: Android, where the app's
   * own native side shows notifications, and a page in the background needs
   * nothing until it is back. What comes meanwhile is kept by the host.
   */
  quietWhenHidden?: boolean;
  /** Tests: whether the page is hidden, and how to hear it change. */
  hidden?: () => boolean;
  onShown?: (listener: () => void) => void | (() => void);
};

const isAndroid = (): boolean =>
  typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

/** Where the app serves the media scheme, ending in a slash. */
const mediaSchemeBase = (): string => {
  const internals = (
    window as Window & {
      __TAURI_INTERNALS__?: { convertFileSrc?: (path: string, protocol: string) => string };
    }
  ).__TAURI_INTERNALS__;
  const base = internals?.convertFileSrc?.('', 'dirac-media') ?? 'dirac-media://localhost/';
  return base.endsWith('/') ? base : `${base}/`;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** The ordinary Tauri invoke keeps both callbacks until one runs. A send
 * can be acknowledged by a take instead, so let it release them then too.
 * Use the same IPC entry point and callback registry as Tauri's invoke. */
const nativeCall = <T>(cmd: string, payload: Record<string, unknown>, signal: AbortSignal) =>
  new Promise<T>((resolve, reject) => {
    const api = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          transformCallback: (handler: (value: unknown) => void, once: boolean) => number;
          unregisterCallback: (id: number) => void;
          ipc?: (message: object) => void;
          invoke: Invoke;
        };
      }
    ).__TAURI_INTERNALS__;
    if (typeof api.ipc !== 'function') {
      api.invoke<T>(cmd, payload).then(resolve, reject);
      return;
    }
    let callback = 0;
    let error = 0;
    const unregister = () => {
      api.unregisterCallback(callback);
      api.unregisterCallback(error);
    };
    callback = api.transformCallback((value) => {
      signal.removeEventListener('abort', unregister);
      unregister();
      resolve(value as T);
    }, true);
    error = api.transformCallback((reason) => {
      signal.removeEventListener('abort', unregister);
      unregister();
      reject(reason);
    }, true);
    if (signal.aborted) {
      unregister();
      return;
    }
    signal.addEventListener('abort', unregister, { once: true });
    api.ipc({ cmd, payload, callback, error });
  });

const RETRY = [1000, 2000, 5000, 10000, 30000];
const CONNECT_MS = 10000;
const REPLY_MS = 30000;
const watchShown = (listener: () => void) => {
  if (typeof document === 'undefined') return undefined;
  document.addEventListener('visibilitychange', listener);
  window.addEventListener('dirac-resume', listener);
  window.addEventListener('focus', listener);
  window.addEventListener('pointerdown', listener);
  return () => {
    document.removeEventListener('visibilitychange', listener);
    window.removeEventListener('dirac-resume', listener);
    window.removeEventListener('focus', listener);
    window.removeEventListener('pointerdown', listener);
  };
};

export class TauriTransport implements Transport {
  onMessage: (down: Down) => void;

  onReattached?: () => void;

  onDetached?: () => void;

  private readonly call: typeof nativeCall;

  private readonly unlisten: void | (() => void);

  private connecting?: AbortController;

  private reconnect?: ReturnType<typeof setTimeout>;

  private retries = 0;

  private connectedAt = 0;

  private recovering = false;

  private away = false;

  private shown = 0;

  private sendStalled = false;

  private readonly questions = new Set<number>();

  private readonly fetcher: typeof fetch;

  private readonly base: () => string;

  private readonly resendMs: number;

  private readonly takeDeadlineMs: number;

  private readonly retakeMaxMs: number;

  private readonly onFatal?: (error: string) => void;

  /** The connection in use, once known. */
  private link: Link | undefined;

  /** Messages not yet in a batch. */
  private queue: Up[] = [];

  /** The batch sent and not yet acknowledged; the next waits for it. */
  private inFlight: Batch | undefined;

  /** The request for messages under way: whether it said `prompt`, and its stop. */
  private taking: { prompt: boolean; abort: AbortController; refresh: boolean } | undefined;

  private nextBatch = 1;

  /** The last batch the backend says it has. */
  private upDone = 0;

  /** The number of the last message from the backend that was taken in. */
  private received = 0;

  /** When the backend was last heard (any answer to a request for messages). */
  private heardAt = Date.now();

  /** Failed requests for messages since the last that worked. */
  private takeFailures = 0;

  private closed = false;

  private readonly quietWhenHidden: boolean;

  private readonly hidden: () => boolean;

  /** Commands sent whose answer has not come. */
  private readonly waiting = new Set<number>();

  /** Open streams of calls: a call goes on in the background. */
  private readonly calls = new Set<number>();

  /** Wakes a paused request for messages. */
  private wake: (() => void) | undefined;

  constructor(options: TauriTransportOptions = {}) {
    this.onMessage = () => undefined;
    const injected = options.invoke;
    this.call = injected ? (cmd, payload) => injected(cmd, payload) : nativeCall;
    this.fetcher = options.fetch ?? ((...args) => fetch(...args));
    const { base } = options;
    this.base = base !== undefined ? () => base : mediaSchemeBase;
    this.resendMs = options.resendMs ?? RESEND_MS;
    this.takeDeadlineMs = options.takeDeadlineMs ?? TAKE_DEADLINE_MS;
    this.retakeMaxMs = options.retakeMaxMs ?? RETAKE_MAX_MS;
    this.onFatal = options.onFatal;
    this.quietWhenHidden = options.quietWhenHidden ?? isAndroid();
    this.hidden =
      options.hidden ??
      (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
    this.unlisten = (options.onShown ?? watchShown)(() => {
      if (this.hidden()) return;
      this.shown += 1;
      this.away = false;
      setNativeAway(false);
      this.wake?.();
    });
    this.connect();
  }

  private retry() {
    const delay = RETRY[Math.min(this.retries, RETRY.length - 1)];
    this.retries += 1;
    this.reconnect = setTimeout(() => this.connect(), delay);
  }

  private connect() {
    if (this.closed) return;
    const attempt = new AbortController();
    this.connecting = attempt;
    const timer = setTimeout(() => {
      attempt.abort();
      setBridgeFault('nothing');
      this.retry();
    }, CONNECT_MS);
    attempt.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    this.call<Link>(`${PLUGIN}|connect`, {}, attempt.signal).then(
      (link) => {
        if (attempt.signal.aborted) return;
        attempt.abort();
        this.link = link;
        this.received = 0;
        this.nextBatch = 1;
        this.upDone = 0;
        this.heardAt = Date.now();
        this.connectedAt = this.heardAt;
        this.take(link);
        if (this.recovering) {
          this.recovering = false;
          this.onReattached?.();
        }
        this.flush();
      },
      (error) => {
        if (attempt.signal.aborted) return;
        attempt.abort();
        if (String(error) === 'the page that sent this has been replaced') {
          this.close();
          return;
        }
        if (this.recovering) {
          setBridgeFault('nothing');
          this.retry();
          return;
        }
        this.onFatal?.(String(error));
        this.failQueued(String(error));
      }
    );
  }

  private prompt(): boolean {
    return this.waiting.size > 0 || this.calls.size > 0;
  }

  send(up: Up): void {
    if (this.closed) return;
    // During replacement the client owns all streams, including ones opened
    // before the next connect returns. Only unsent commands cross the gap.
    if (this.recovering && up.t !== 'req') return;
    if (up.t === 'answer' && !this.questions.delete(up.id)) return;
    if (up.t === 'req') this.waiting.add(up.id);
    if (up.t === 'sub' && up.stream === 'call') this.calls.add(up.id);
    if (up.t === 'unsub') {
      this.calls.delete(up.id);
      const at = this.queue.findIndex((queued) => queued.t === 'sub' && queued.id === up.id);
      if (at >= 0) {
        this.queue.splice(at, 1);
        return;
      }
    }
    this.queue.push(up);
    this.flush();
    if (this.prompt()) {
      if (this.taking && !this.taking.prompt) this.refresh();
      this.wake?.();
    }
  }

  private refresh() {
    if (this.taking) {
      this.taking.refresh = true;
      this.taking.abort.abort();
    }
  }

  /** Whether the page needs the backend's messages now. */
  private needed(): boolean {
    return !this.quietWhenHidden || (!this.hidden() && !this.away) || this.prompt();
  }

  /** Waits until the page needs messages again (`quietWhenHidden`). */
  private async untilNeeded() {
    while (!this.closed && !this.needed()) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = undefined;
    }
  }

  /** Stops taking messages and sending. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unlisten?.();
    this.connecting?.abort();
    clearTimeout(this.reconnect);
    this.taking?.abort.abort();
    this.inFlight?.cancel?.();
    this.calls.clear();
    this.waiting.clear();
    this.questions.clear();
    setNativeAway(false);
    setBridgeFault(undefined);
    this.wake?.();
    this.link = undefined;
    clearTimeout(this.inFlight?.timer);
    this.inFlight = undefined;
    this.queue = [];
  }

  forget(id: number): void {
    this.waiting.delete(id);
    const keep = (up: Up) => up.t !== 'req' || up.id !== id;
    this.queue = this.queue.filter(keep);
    // Retire this slot, never refill it. The original and any reduced
    // retries compete for the same host receipt. Even an empty retry
    // seals the number against a late original before the next batch.
    if (this.inFlight) this.inFlight.messages = this.inFlight.messages.filter(keep);
  }

  // One backend serves every account, so the account does not matter here.
  // eslint-disable-next-line class-methods-use-this
  stage(_account: string | undefined, file: Blob): Promise<FileRef> {
    return stageNative(file);
  }

  // eslint-disable-next-line class-methods-use-this
  discard(_account: string | undefined, file: FileRef): void {
    discardNative(file);
  }

  /**
   * Says in the diagnostics how the way to the backend is, when a stream
   * waited long for its first answer: whether the backend's messages still
   * come and whether a batch waits for word of its arrival. With both
   * well, what waits is the backend itself.
   */
  check(): void {
    const heardMsAgo = Date.now() - this.heardAt;
    diagnostics.note('link-check', {
      heardMsAgo,
      sendings: this.inFlight?.sendings,
      takeFailures: this.takeFailures,
      connected: this.link !== undefined,
    });
    if (heardMsAgo >= CONNECT_MS) this.refresh();
  }

  /** One take at a time. An idle desktop poll may last 50 seconds. A
   * command gets a fresh poll within half its ordinary silence budget. */
  private async take(link: Link) {
    while (this.link === link) {
      // eslint-disable-next-line no-await-in-loop
      await this.untilNeeded();
      if (this.link !== link) return;
      const prompt = this.prompt();
      const { shown } = this;
      const url = `${this.base()}link/take?connection=${link.connection}&key=${encodeURIComponent(
        link.key
      )}${prompt ? '&prompt=1' : ''}`;
      const taking = { prompt, abort: new AbortController(), refresh: false };
      this.taking = taking;
      const ms = prompt ? Math.min(this.takeDeadlineMs, REPLY_MS) : this.takeDeadlineMs;
      const timer = setTimeout(() => taking.abort.abort(), ms);
      // Some webviews only cancel the native request after a delay. The
      // page deadline covers both the request and its body independently.
      const cancelled = new Promise<never>((_, reject) => {
        taking.abort.signal.addEventListener('abort', () => reject(taking.abort.signal.reason), {
          once: true,
        });
      });
      cancelled.catch(() => undefined);
      try {
        // eslint-disable-next-line no-await-in-loop
        const response = await Promise.race([
          cancelled,
          this.fetcher(url, {
            headers: { Accept: `application/json; after=${this.received}` },
            cache: 'no-store',
            signal: taking.abort.signal,
          }),
        ]);
        if (this.link !== link) return;
        if (response.status === 409) {
          // A newer page owns this window. Never reclaim it.
          this.close();
          return;
        }
        if (response.status === 410) {
          this.lost();
          return;
        }
        if (!response.ok) {
          // Consume even an error under the same deadline. Never log the body.
          // eslint-disable-next-line no-await-in-loop
          await Promise.race([cancelled, response.text()]);
          throw new Error(`take failed (${response.status})`);
        }
        // eslint-disable-next-line no-await-in-loop
        const taken: Taken = await Promise.race([cancelled, response.json()]);
        if (this.link !== link) return;
        this.taking = undefined;
        this.takeFailures = 0;
        if (Date.now() - this.connectedAt >= REPLY_MS) this.retries = 0;
        this.heardAt = Date.now();
        setBridgeFault(this.sendStalled ? 'send' : undefined);
        if (shown === this.shown && this.quietWhenHidden) {
          this.away = taken.away === true;
          setNativeAway(this.away);
        }
        this.acknowledged(taken.up);
        this.takeIn(taken);
      } catch {
        clearTimeout(timer);
        if (this.taking === taking) this.taking = undefined;
        if (this.link !== link) return;
        if (!taking.refresh) {
          this.takeFailures += 1;
          diagnostics.note('link-take-failed', { failures: this.takeFailures });
          if (Date.now() - this.heardAt >= CONNECT_MS)
            setBridgeFault(this.sendStalled ? 'nothing' : 'channel');
          // eslint-disable-next-line no-await-in-loop
          await sleep(Math.min(250 * 2 ** (this.takeFailures - 1), this.retakeMaxMs));
        }
      } finally {
        clearTimeout(timer);
        if (this.taking === taking) this.taking = undefined;
      }
    }
  }

  /** Hands on the messages not taken in before, in order. */
  private takeIn(taken: Taken) {
    taken.downs.forEach((down, index) => {
      const number = taken.first + index;
      if (number <= this.received) return;
      this.received = number;
      if (down.t === 'res') {
        this.waiting.delete(down.id);
        if (!down.ok) this.calls.delete(down.id);
      } else if (down.t === 'end') {
        this.calls.delete(down.sub);
        if (down.error.code === 'bad_request') this.send({ t: 'unsub', id: down.sub });
      } else if (down.t === 'ask') this.questions.add(down.id);
      else if (down.t === 'unask') this.questions.delete(down.id);
      try {
        this.onMessage(down);
      } catch (error) {
        // One message that could not be taken in holds up none after it.
        diagnostics.note('link-delivery-threw', {
          t: (down as { t?: string }).t,
          error: String(error).slice(0, 120),
        });
        // eslint-disable-next-line no-console
        console.error(error);
      }
    });
  }

  /**
   * The connection is gone, or its messages were dropped for a page that
   * did not take them: connect again. Every stream starts over with a
   * fresh snapshot (`onReattached`), what is on screen stays meanwhile.
   * What was never sent goes on the new connection; a command of a batch
   * that was sent and not acknowledged may or may not have run, and says
   * so.
   */
  private lost() {
    diagnostics.note('link-lost');
    this.recovering = true;
    this.calls.clear();
    this.questions.clear();
    this.sendStalled = false;
    this.queue = this.queue.filter((up) => up.t === 'req');
    this.link = undefined;
    this.onDetached?.();
    const batch = this.inFlight;
    this.inFlight = undefined;
    if (batch) {
      batch.cancel?.();
      clearTimeout(batch.timer);
    }
    const queued = new Set(this.queue.flatMap((up) => (up.t === 'req' ? [up.id] : [])));
    Array.from(this.waiting).forEach((id) => {
      if (!queued.has(id)) {
        this.waiting.delete(id);
        this.onMessage({ t: 'res', id, ok: false, error: this.failError('unknown') });
      }
    });
    if (this.retries > 0) setBridgeFault('nothing');
    this.retry();
  }

  /** The backend has every batch up to `number`. */
  private acknowledged(number: number) {
    if (number > this.upDone) this.upDone = number;
    const batch = this.inFlight;
    if (batch && batch.number <= this.upDone) {
      batch.cancel?.();
      clearTimeout(batch.timer);
      this.inFlight = undefined;
      if (this.sendStalled && !this.takeFailures) setBridgeFault(undefined);
      this.sendStalled = false;
      this.flush();
    }
  }

  /**
   * Sends what is queued as one batch, once the batch before is
   * acknowledged, so the backend takes the messages in the order they were
   * sent. Messages sent in the same task go together.
   */
  private flush() {
    const { link } = this;
    if (!link || this.inFlight || this.queue.length === 0) return;
    const batch: Batch = { number: this.nextBatch, messages: this.queue, sendings: 0 };
    this.nextBatch += 1;
    this.queue = [];
    this.inFlight = batch;
    this.transmit(link, batch);
  }

  /**
   * Sends a batch, and again, with the same number, until the backend says
   * it has it: in the call's answer or in an answer to a request for
   * messages. The backend handles each number once.
   */
  private transmit(link: Link, batch: Batch) {
    // eslint-disable-next-line no-param-reassign
    batch.sendings += 1;
    const { sendings } = batch;
    batch.cancel?.();
    const attempt = new AbortController();
    // eslint-disable-next-line no-param-reassign
    batch.cancel = () => attempt.abort();
    this.call<void>(
      `${PLUGIN}|send`,
      {
        connection: link.connection,
        batch: batch.number,
        messages: batch.messages,
      },
      attempt.signal
    ).then(
      () => {
        if (this.link === link) this.acknowledged(batch.number);
      },
      (error) => {
        if (attempt.signal.aborted || this.inFlight !== batch || this.link !== link) return;
        // The host refused the call before handling it (no backend, or
        // another page connected). The first sending surely did not run;
        // after a lost one, nobody can say.
        batch.cancel?.();
        clearTimeout(batch.timer);
        this.inFlight = undefined;
        this.sendStalled = false;
        const message = String(error);
        batch.messages.forEach((up) => this.fail(up, sendings === 1 ? message : 'unknown'));
        if (message === 'the page that sent this has been replaced') {
          this.close();
          return;
        }
        this.flush();
      }
    );
    clearTimeout(batch.timer);
    // eslint-disable-next-line no-param-reassign
    batch.timer = setTimeout(() => {
      if (this.inFlight !== batch || this.link !== link) return;
      if (sendings >= 2 && !this.sendStalled) {
        this.sendStalled = true;
        setBridgeFault(this.takeFailures ? 'nothing' : 'send');
      }
      diagnostics.note('link-send-again', { batch: batch.number, sendings: batch.sendings });
      this.transmit(link, batch);
    }, Math.min(this.resendMs * 2 ** (sendings - 1), RESEND_MAX_MS));
  }

  private failQueued(message: string) {
    const { queue } = this;
    this.queue = [];
    queue.forEach((up) => this.fail(up, message));
  }

  // eslint-disable-next-line class-methods-use-this
  private failError(message: string) {
    return message === 'unknown'
      ? {
          code: 'timeout' as const,
          message:
            'Dirac lost touch with its backend while this was on its way. It may or may not have been done.',
        }
      : { code: 'internal' as const, message };
  }

  /**
   * Answers what the backend will not: a command fails (`timeout` when it
   * may have run), a stream ends.
   */
  private fail(up: Up, message: string) {
    if (up.t === 'req') this.waiting.delete(up.id);
    if (up.t === 'sub') this.calls.delete(up.id);
    const error = this.failError(message);
    if (up.t === 'req') this.onMessage({ t: 'res', id: up.id, ok: false, error });
    else if (up.t === 'sub') this.onMessage({ t: 'end', sub: up.id, error });
  }
}
