/* eslint-disable max-classes-per-file */
import type {
  BackendError as BackendErrorData,
  Commands,
  Down,
  FileRef,
  Streams,
  Up,
} from './protocol.gen';

/**
 * Carries messages between the UI and the backend. Each host has its own:
 * workers on the web, IPC in the desktop and mobile apps, a socket for the
 * bouncer.
 */
export interface Transport {
  send(up: Up): void;
  /** Set by the client before anything is sent. */
  onMessage: (down: Down) => void;
  /**
   * Hands the backend of an account a file, outside the protocol, and
   * resolves to the reference a command names it by. A file is used once.
   */
  stage(account: string | undefined, file: Blob): Promise<FileRef>;
}

/** A command the backend refused, or a stream it ended. */
export class BackendError extends Error {
  readonly code: BackendErrorData['code'];

  readonly matrix?: BackendErrorData['matrix'];

  constructor(data: BackendErrorData) {
    super(data.message);
    this.name = 'BackendError';
    this.code = data.code;
    this.matrix = data.matrix;
  }

  /** The Matrix error code, such as `M_FORBIDDEN`, when the homeserver gave one. */
  get errcode(): string | undefined {
    return this.matrix?.errcode;
  }
}

export type StreamName = keyof Streams;
export type CommandName = keyof Commands;

/** Receives what one open stream carries. */
export type StreamSink<S extends StreamName> = {
  /** The full state. Replaces whatever came before. */
  snapshot(data: Streams[S]['snapshot']): void;
  /** Changes since the previous message. */
  diff(ops: Array<Streams[S]['op']>): void;
  /** The stream is over; nothing more arrives. */
  end(error: BackendError): void;
};

type OpenStream = {
  account: string | undefined;
  stream: StreamName;
  params: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sink: StreamSink<any>;
  nextSeq: number;
};

export type BackendEvent = { account?: string; kind: string; data: unknown };

/**
 * Speaks the protocol: numbers requests and subscriptions, matches answers
 * to them, and opens a stream again when a message of it went missing.
 */
export class BackendClient {
  private nextId = 1;

  private readonly pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: BackendError) => void }
  >();

  private readonly streams = new Map<number, OpenStream>();

  private readonly eventListeners = new Set<(event: BackendEvent) => void>();

  private readonly transport: Transport;

  constructor(transport: Transport) {
    this.transport = transport;
    this.transport.onMessage = (down) => this.receive(down);
  }

  /** Runs a command. Without an account it is app-level. */
  request<M extends CommandName>(
    method: M,
    params: Commands[M]['params'],
    account?: string
  ): Promise<Commands[M]['result']> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (result: unknown) => void, reject });
      this.transport.send({ t: 'req', id, account, method, params });
    });
  }

  /** Hands a file to the backend of an account, for one command to use. */
  stage(file: Blob, account?: string): Promise<FileRef> {
    return this.transport.stage(account, file);
  }

  /** Opens a stream. The returned function closes it. */
  subscribe<S extends StreamName>(
    stream: S,
    params: Streams[S]['params'],
    account: string | undefined,
    sink: StreamSink<S>
  ): () => void {
    const open: OpenStream = { account, stream, params, sink, nextSeq: 0 };
    let id = this.open(open);
    // A stream that is opened again after a gap gets a new ID; closing has
    // to find it under whichever ID it has by then.
    const current = () => {
      if (this.streams.get(id) === open) return id;
      const entry = Array.from(this.streams).find(([, value]) => value === open);
      if (entry) [id] = entry;
      return entry ? id : undefined;
    };
    return () => {
      const openId = current();
      if (openId === undefined) return;
      this.streams.delete(openId);
      this.transport.send({ t: 'unsub', id: openId });
    };
  }

  /** Listens to one-off events. The returned function stops listening. */
  onEvent(listener: (event: BackendEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private open(open: OpenStream): number {
    const id = this.nextId;
    this.nextId += 1;
    this.streams.set(id, open);
    this.transport.send({
      t: 'sub',
      id,
      account: open.account,
      stream: open.stream,
      params: open.params,
    });
    return id;
  }

  private receive(down: Down) {
    switch (down.t) {
      case 'res': {
        const pending = this.pending.get(down.id);
        if (!pending) break;
        this.pending.delete(down.id);
        if (down.ok) pending.resolve(down.result);
        else pending.reject(new BackendError(down.error));
        break;
      }
      case 'snap':
      case 'diff': {
        const open = this.streams.get(down.sub);
        if (!open) break;
        if (down.seq !== open.nextSeq) {
          // A message went missing. Start over with a fresh snapshot.
          this.streams.delete(down.sub);
          this.transport.send({ t: 'unsub', id: down.sub });
          open.nextSeq = 0;
          this.open(open);
          break;
        }
        open.nextSeq += 1;
        if (down.t === 'snap') open.sink.snapshot(down.data);
        else open.sink.diff(down.ops);
        break;
      }
      case 'end': {
        const open = this.streams.get(down.sub);
        if (!open) break;
        this.streams.delete(down.sub);
        open.sink.end(new BackendError(down.error));
        break;
      }
      case 'event':
        this.eventListeners.forEach((listener) =>
          listener({ account: down.account, kind: down.kind, data: down.data })
        );
        break;
      default:
      // No command asks yet, so an `ask` has nobody to go to.
    }
  }
}
