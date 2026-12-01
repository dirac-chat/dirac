import { Channel, invoke } from '@tauri-apps/api/core';
import type { Transport } from './client';
import type { Down, FileRef, Up } from './protocol.gen';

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
 * Files that stand for a file shared to the app, by the ID of the copy the
 * share target made of it. The backend takes such a file from its copy.
 */
const sharedCopies = new WeakMap<Blob, string>();

/** Marks `file` as holding the bytes of the shared file `share`. */
export const markSharedCopy = (file: Blob, share: string): void => {
  sharedCopies.set(file, share);
};

/**
 * Hands a file to the backend: a shared file by the ID of its copy, which
 * the backend reads and deletes, so that its bytes need not go over from
 * the page; any other file, or a shared one whose copy is gone, in parts.
 */
export const stageFile = async (
  call: Invoke,
  file: Blob,
  encoding: PartEncoding = RAW_PARTS
): Promise<FileRef> => {
  const share = sharedCopies.get(file);
  if (share !== undefined) {
    // The copy goes with the first hand-over.
    sharedCopies.delete(file);
    try {
      return await call<FileRef>(`${PLUGIN}|stage_share`, { share });
    } catch {
      // The page has the bytes as well.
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
};

export class TauriTransport implements Transport {
  onMessage: (down: Down) => void;

  private queue: Up[] = [];

  private flushing = false;

  /** The number the backend gave this page's connection. */
  private readonly connected: Promise<number>;

  constructor(options: TauriTransportOptions = {}) {
    this.onMessage = () => undefined;
    const channel = new Channel<Down[]>();
    channel.onmessage = (batch) => batch.forEach((down) => this.onMessage(down));
    // Connecting again, after a reload, closes what the page had open before.
    this.connected = invoke<number>(`${PLUGIN}|connect`, { channel });
    this.connected.catch((error) => options.onFatal?.(String(error)));
  }

  send(up: Up): void {
    this.queue.push(up);
    this.flush();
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
      try {
        // eslint-disable-next-line no-await-in-loop
        await invoke<void>(`${PLUGIN}|send`, { connection, messages });
      } catch (error) {
        messages.forEach((up) => this.fail(up, String(error)));
      }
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
