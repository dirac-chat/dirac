import { Channel, invoke } from '@tauri-apps/api/core';
import { isHostFile } from './hostFile';
import type { Transport } from './client';
import type { Down, FileRef, Up } from './protocol.gen';
import { diagnostics } from '../app/utils/diagnostics';
import { type BridgeFault, setBridgeFault } from './bridgeHealth';

/**
 * The transport of the desktop and mobile apps. The backend runs natively in
 * the app's process (`backend/host-tauri`): messages go to it through one
 * command and come back on one channel, in batches.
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
 * whole. The first call starts the file, each later one names it, and every
 * call but the last says that more follows.
 */
export const stageInParts = async (
  call: Invoke,
  file: Blob,
  encoding: PartEncoding = RAW_PARTS
): Promise<FileRef> => {
  let id: string | undefined;
  let offset = 0;
  do {
    const end = Math.min(offset + encoding.size, file.size);
    // eslint-disable-next-line no-await-in-loop
    const data = await encoding.encode(file.slice(offset, end));
    const headers: Record<string, string> = {};
    if (id !== undefined) headers['Dirac-Stage-Id'] = id;
    if (end < file.size) headers['Dirac-Stage-More'] = '1';
    // eslint-disable-next-line no-await-in-loop
    const ref: FileRef = await call<FileRef>(`${PLUGIN}|stage`, data, { headers });
    id = ref.id;
    offset = end;
  } while (offset < file.size);
  return { id };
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
  return stageInParts(call, file, encoding);
};

/**
 * Hands a file to the backend of the desktop or mobile app: a shared file
 * from its copy, any other in parts.
 */
export const stageNative = (file: Blob): Promise<FileRef> =>
  stageFile(invoke, file, partEncoding());

/** Whether the page runs in the desktop or mobile app. */
export const nativeHostAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  !!(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

export type TauriTransportOptions = {
  /** Called when the backend could not start or the window could not attach. */
  onFatal?: (error: string) => void;
  /** Tests: the calls into the app, and the channel its messages come by. */
  invoke?: Invoke;
  channel?: () => { onmessage: (batch: Down[]) => void };
  /** Tests: how long the check waits for each answer. */
  checkMs?: number;
};

/** How long `check` waits for an answer to its call and for its echo. */
const CHECK_MS = 10_000;

/** What `promise` gives, or `undefined` after `ms` or when it fails. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      }
    );
  });

export class TauriTransport implements Transport {
  onMessage: (down: Down) => void;

  private queue: Up[] = [];

  private flushing = false;

  /** The number the backend gave this page's connection. */
  private readonly connected: Promise<number>;

  private readonly call: Invoke;

  private readonly checkMs: number;

  /** When the `send` call under way began, while it has no answer. */
  private sendingSince: number | undefined;

  /** The number of the last check's echo; one check runs at a time. */
  private probes = 0;

  private checking = false;

  private echoed: ((number: number) => void) | undefined;

  /** The connection's number, once `connect` answered. */
  private connection: number | undefined;

  constructor(options: TauriTransportOptions = {}) {
    this.onMessage = () => undefined;
    this.call = options.invoke ?? invoke;
    this.checkMs = options.checkMs ?? CHECK_MS;
    const channel = options.channel?.() ?? new Channel<Down[]>();
    channel.onmessage = (batch) =>
      batch.forEach((down) => {
        if (down.t === 'event' && down.kind === 'link.echo') this.echoed?.(Number(down.data));
        else this.onMessage(down);
      });
    // Connecting again, after a reload, closes what the page had open before.
    this.connected = this.call<number>(`${PLUGIN}|connect`, { channel });
    this.connected.then(
      (connection) => {
        this.connection = connection;
      },
      (error) => options.onFatal?.(String(error))
    );
  }

  /**
   * Looks at the way to the backend when a stream waited long for its first
   * answer, and only records what it finds: whether a call's answer comes
   * back, whether the channel still brings messages (an echo of the app's
   * own, past the backend's work), and how long a `send` has gone
   * unanswered. One line in the diagnostics names what is dead; the banner
   * offers a restart when it is the way and not the backend.
   */
  check(): void {
    if (this.checking) return;
    this.checking = true;
    this.probe()
      .then(({ verdict, ...seen }) => {
        diagnostics.note('link-check', { verdict, ...seen });
        setBridgeFault(verdict === 'backend' ? undefined : verdict);
      })
      .finally(() => {
        this.checking = false;
      });
  }

  private async probe(): Promise<{
    verdict: BridgeFault | 'backend';
    answerMs?: number;
    echoMs?: number;
    sendWaitingMs?: number;
  }> {
    const since = Date.now();
    this.probes += 1;
    const number = this.probes;
    const echo = new Promise<number>((resolve) => {
      this.echoed = (heard) => {
        if (heard === number) resolve(Date.now());
      };
    });
    // Before the backend has started the page has no connection yet: the
    // app refuses the call then, and a refusal is an answer as good as any.
    const answer = within(
      this.call<void>(`${PLUGIN}|probe`, { connection: this.connection ?? 0, number }).then(
        () => Date.now(),
        () => Date.now()
      ),
      this.checkMs
    );
    const [answeredAt, echoedAt] = await Promise.all([answer, within(echo, this.checkMs)]);
    this.echoed = undefined;
    const sendWaitingMs =
      this.sendingSince === undefined ? undefined : Date.now() - this.sendingSince;
    let verdict: BridgeFault | 'backend' = 'backend';
    if (answeredAt === undefined && echoedAt === undefined) verdict = 'nothing';
    else if (this.connection === undefined) verdict = 'backend';
    else if (echoedAt === undefined) verdict = 'channel';
    else if (sendWaitingMs !== undefined && sendWaitingMs > this.checkMs) verdict = 'send';
    return {
      verdict,
      answerMs: answeredAt === undefined ? undefined : answeredAt - since,
      echoMs: echoedAt === undefined ? undefined : echoedAt - since,
      sendWaitingMs,
    };
  }

  send(up: Up): void {
    this.queue.push(up);
    this.flush();
  }

  forget(id: number): void {
    this.queue = this.queue.filter((up) => up.t !== 'req' || up.id !== id);
  }

  // One backend serves every account, so the account does not matter here.
  // eslint-disable-next-line class-methods-use-this
  stage(_account: string | undefined, file: Blob): Promise<FileRef> {
    return stageNative(file);
  }

  /**
   * Sends what is queued, one call at a time, so the backend takes the
   * messages in the order they were sent. Messages sent in the same task go
   * together.
   */
  private async flush() {
    if (this.flushing) return;
    this.flushing = true;
    let connection: number;
    try {
      connection = await this.connected;
    } catch (error) {
      this.flushing = false;
      this.failQueued(String(error));
      return;
    }
    while (this.queue.length > 0) {
      const messages = this.queue;
      this.queue = [];
      this.sendingSince = Date.now();
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.call<void>(`${PLUGIN}|send`, { connection, messages });
      } catch (error) {
        messages.forEach((up) => this.fail(up, String(error)));
      }
      this.sendingSince = undefined;
    }
    this.flushing = false;
  }

  private failQueued(message: string) {
    const { queue } = this;
    this.queue = [];
    queue.forEach((up) => this.fail(up, message));
  }

  private fail(up: Up, message: string) {
    const error = { code: 'internal' as const, message };
    if (up.t === 'req') this.onMessage({ t: 'res', id: up.id, ok: false, error });
    else if (up.t === 'sub') this.onMessage({ t: 'end', sub: up.id, error });
  }
}
