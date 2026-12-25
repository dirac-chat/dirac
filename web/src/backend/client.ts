/* eslint-disable max-classes-per-file */
import { diagnostics } from '../app/utils/diagnostics';
import type {
  Asks,
  AskKind,
  BackendError as BackendErrorData,
  Commands,
  Down,
  FileRef,
  Streams,
  Up,
} from './protocol.gen';
import { PROTOCOL_VERSION } from './protocol.gen';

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
  stage(account: string | undefined, file: Blob, signIn?: string): Promise<FileRef>;
  /**
   * Drops a staged file no command took: the page gave up on it (the user
   * withdrew what it was for, staging or the command failed). A file a
   * command took is gone already, and naming it does nothing. Hosts that
   * hold staged files outside the page's control implement it.
   */
  discard?(account: string | undefined, file: FileRef): void;
  /**
   * Lets go of the backend for good, once it was lost: a new start makes a
   * new transport.
   */
  close?(): void;
  /**
   * Forgets a request the page gave up on: one still waiting to go out is
   * never sent, and nothing is kept for its answer.
   */
  forget?(id: number): void;
  /**
   * Keeps the backend running while this window is in a call, or lets it go
   * again: a newer version of the app, opened meanwhile, waits for the call
   * to end instead of stopping it.
   */
  hold?(holding: boolean): void;
  showAccount?(account: string): void;
  /**
   * Set by the client: the transport reached the backend again on a new
   * connection (a server's socket that came back), which has none of the
   * streams the old one had open.
   */
  onReattached?: () => void;
  /**
   * Set by the client: what fed these subscriptions is gone, and reached
   * again without them, while the others go on.
   */
  onStreamsLost?: (subs: number[]) => void;
  /** Cancel questions immediately, before the next connection can reuse their IDs. */
  onDetached?: () => void;
  /**
   * Makes sure the backend's answers still reach the page, and connects
   * again if they do not: a stream waited long for its first answer.
   */
  check?(): void;
  /**
   * Whether the backend of the account on this slot is starting again by
   * itself, and not by the user's act: its worker was gone.
   */
  startsAnew?(slot: string): boolean;
  /** The user asks for what has not loaded: nothing waits longer to be tried again. */
  hurry?(): void;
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
  /**
   * The state. A complete snapshot replaces whatever came before; a
   * `partial` one only adds and updates (see `Down`'s `snap`).
   */
  snapshot(data: Streams[S]['snapshot'], partial: boolean): void;
  /** Changes since the previous message. */
  diff(ops: Array<Streams[S]['op']>): void;
  /** The next subscription will begin with a replacement snapshot. */
  gap?(): void;
  /** The stream is over; nothing more arrives. */
  end(error: BackendError): void;
};

type OpenStream = {
  account: string | undefined;
  signIn: string | undefined;
  stream: StreamName;
  params: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sink: StreamSink<any>;
  nextSeq: number;
  /** How many of its messages threw as they were taken in. */
  threw?: number;
};

/** How many times a stream starts over after its messages threw, before it ends. */
const THROWS_BEFORE_END = 3;

export type BackendEvent = { account?: string; kind: string; data: unknown };

/** A question the backend puts to the user in the middle of a command. */
export type Ask = { [K in AskKind]: { kind: K; data: Asks[K]['data'] } }[AskKind];

/** What answers an ask of this kind. */
export type AskAnswer<K extends AskKind = AskKind> = Asks[K]['answer'];

/**
 * Answers the questions of one command. Resolving to null gives up, which
 * fails the command `cancelled`. `signal` aborts when the backend no longer
 * needs the answer; whatever the handler resolves to after that is dropped.
 */
export type AskHandler = (ask: Ask, signal: AbortSignal) => Promise<AskAnswer | null>;

export type RequestOptions = {
  /** Answers the command's questions. Without it, each is given up on. */
  onAsk?: AskHandler;
  /** The command's bound on silence, in place of `silenceOf` (tests). */
  silenceMs?: number;
  /**
   * The sign-in the request is for (`AccountSummary.signIn`): refused once
   * that sign-in is over, never run on a later one of the account.
   */
  signIn?: string;
};

/**
 * How long a command may go without a word from the backend (its answer, a
 * question, or `working`) before the page gives up on it. A command that
 * gets on says `working` every few seconds (`WORKING_EVERY` in the
 * backend's `conn.rs`); one silent this long is stuck, or its worker or
 * the way back from it is. Longer than any one request to a homeserver
 * takes (30 s at most, then retried).
 */
export const COMMAND_SILENCE_MS = 60_000;

/** Commands that wait, by design, on something that does not wake them. */
const LONG_SILENCES: Partial<Record<CommandName, number>> = {
  // Waits up to five minutes for the user to sign in in the system's browser.
  'auth.loginSso': 6 * 60_000,
  // Waits up to five minutes for the homeserver to close the account, which
  // it does before it answers, then removes it or asks about the session.
  'account.deactivate': 6 * 60_000,
};

/** The bound on silence of a command. */
export const silenceOf = (method: CommandName): number =>
  LONG_SILENCES[method] ?? COMMAND_SILENCE_MS;

/**
 * The browser suites shorten every bound in a development build, to see a
 * stalled command given up in the app (`crypto.browser.mjs`).
 */
const testSilence = (): number | undefined =>
  import.meta.env?.DEV
    ? (globalThis as { diracTestSilenceMs?: number }).diracTestSilenceMs
    : undefined;

type Pending = {
  method: CommandName;
  resolve: (result: unknown) => void;
  reject: (error: BackendError) => void;
  onAsk?: AskHandler;
  silenceMs: number;
  /** Gives up on the command once it ran out; none while the user is asked. */
  timer?: ReturnType<typeof setTimeout>;
  /** Questions of the command the user has yet to answer. */
  asking: number;
};

/**
 * Speaks the protocol: numbers requests and subscriptions, matches answers
 * to them, and opens a stream again when a message of it went missing.
 */
export class BackendClient {
  private nextId = 1;

  private readonly pending = new Map<number, Pending>();

  /** Questions waiting for an answer, by ID, with the request they are of. */
  private readonly asks = new Map<number, { req: number; abort: AbortController }>();

  private readonly streams = new Map<number, OpenStream>();

  /**
   * Streams of a connection that is gone, kept until the new one is known
   * to speak this protocol; then they open on it. Until then nothing
   * reaches them, and what they carried stays as it was.
   */
  private readonly parked = new Set<OpenStream>();

  /** Counts reattachments: only the latest one opens the parked streams. */
  private reattachments = 0;

  /** Why nothing reaches the backend any more, once it does not. */
  private frozen: BackendError | undefined;

  private readonly frozenListeners = new Set<(error: BackendError) => void>();

  private readonly eventListeners = new Set<(event: BackendEvent) => void>();

  private readonly transport: Transport;

  /** See `Transport.check`. */
  check(): void {
    this.transport.check?.();
  }

  /** See `Transport.startsAnew`. */
  startsAnew(slot: string): boolean {
    return this.transport.startsAnew?.(slot) ?? false;
  }

  /** See `Transport.hurry`. */
  hurry(): void {
    this.transport.hurry?.();
  }

  /** See `Transport.hold`. */
  hold(holding: boolean): void {
    this.transport.hold?.(holding);
  }

  /** Tells the browser backend which account the focused tab displays. */
  showAccount(account: string): void {
    this.transport.showAccount?.(account);
  }

  constructor(transport: Transport) {
    this.transport = transport;
    this.transport.onMessage = (down) => this.receive(down);
    this.transport.onReattached = () => this.reattached();
    this.transport.onStreamsLost = (subs) => subs.forEach((sub) => this.startOver(sub));
    this.transport.onDetached = () => {
      this.reattachments += 1;
      Array.from(this.asks.keys()).forEach((id) => this.dropAsk(id));
    };
  }

  /**
   * The backend is reached on a new connection: every open stream starts
   * over with a fresh snapshot, as after a gap, and the questions of the
   * old connection are gone. A call's stream cannot start over (see
   * `receive`): it ends.
   */
  private reattached() {
    if (this.frozen) return;
    diagnostics.note('backend-reattached');
    Array.from(this.asks.keys()).forEach((id) => this.dropAsk(id));
    const open = Array.from(this.streams.values());
    this.streams.clear();
    open.forEach((stream) => {
      if (stream.stream === 'call') {
        stream.sink.end(
          new BackendError({ code: 'network', message: 'the connection to the server was lost' })
        );
        return;
      }
      stream.sink.gap?.();
      this.parked.add(stream);
    });
    // The new connection may reach a backend of another version (a server
    // updated meanwhile): the streams open on it only once it speaks this
    // protocol. If it does not, they keep what they had, and the app is
    // told (`onFrozen`).
    this.reattachments += 1;
    const reattachment = this.reattachments;
    const reopen = () => {
      if (reattachment !== this.reattachments || this.frozen) return;
      const parked = Array.from(this.parked);
      this.parked.clear();
      parked.forEach((stream) => {
        // eslint-disable-next-line no-param-reassign
        stream.nextSeq = 0;
        this.open(stream);
      });
    };
    this.request('app.hello', { protocolVersion: PROTOCOL_VERSION }).then(reopen, (error) => {
      if (reattachment !== this.reattachments) return;
      if (error instanceof BackendError && error.code === 'unsupported') {
        this.freeze('Dirac was updated. Reload this tab to go on.');
        return;
      }
      reopen();
    });
  }

  /**
   * Nothing reaches the backend any more: it is of another version of the
   * app than this page (`message` says which). What the open streams carry
   * stays as it was, with no end; a command fails at once, and a stream
   * opened from now on ends, saying why.
   */
  freeze(message: string): void {
    if (this.frozen) return;
    diagnostics.note('backend-frozen');
    this.frozen = new BackendError({ code: 'cancelled', message });
    const error = this.frozen;
    this.parked.clear();
    Array.from(this.pending.keys()).forEach((id) =>
      this.giveUp(id, { code: 'cancelled', message })
    );
    this.frozenListeners.forEach((listener) => listener(error));
  }

  /** Whether nothing reaches the backend any more (`freeze`). */
  isFrozen(): boolean {
    return this.frozen !== undefined;
  }

  /** Hears once nothing reaches the backend any more (`freeze`). */
  onFrozen(listener: (error: BackendError) => void): () => void {
    if (this.frozen) listener(this.frozen);
    else this.frozenListeners.add(listener);
    return () => {
      this.frozenListeners.delete(listener);
    };
  }

  /** Runs a command. Without an account it is app-level. */
  request<M extends CommandName>(
    method: M,
    params: Commands[M]['params'],
    account?: string,
    options: RequestOptions = {}
  ): Promise<Commands[M]['result']> {
    const id = this.nextId;
    this.nextId += 1;
    if (this.frozen) return Promise.reject(this.frozen);
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        method,
        resolve: resolve as (result: unknown) => void,
        reject,
        onAsk: options.onAsk,
        silenceMs: options.silenceMs ?? testSilence() ?? silenceOf(method),
        asking: 0,
      });
      this.wait(id);
      const { signIn } = options;
      try {
        this.transport.send({ t: 'req', id, account, signIn, method, params });
      } catch (error) {
        this.giveUp(id, { code: 'internal', message: `could not send: ${String(error)}` });
      }
    });
  }

  /** Waits for a word about the command anew, unless the user is asked. */
  private wait(id: number) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.timer = undefined;
    if (pending.asking > 0) return;
    pending.timer = setTimeout(
      () =>
        this.giveUp(id, {
          code: 'timeout',
          message:
            'Dirac got no answer in time and stopped waiting. It may or may not have been done.',
        }),
      pending.silenceMs
    );
    // Under Node (tests, tools) a command waited for keeps nothing running.
    (pending.timer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Settles a command that is not over for the backend: its answer, should
   * it come later, is dropped, and so are its questions.
   */
  private giveUp(id: number, error: BackendErrorData) {
    const pending = this.settle(id);
    if (!pending) return;
    this.transport.forget?.(id);
    pending.reject(new BackendError(error));
  }

  /** Takes a command out of what is waited for. */
  private settle(id: number): Pending | undefined {
    const pending = this.pending.get(id);
    if (!pending) return undefined;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    // Whatever the command asked no longer matters once it is over.
    this.asks.forEach((ask, askId) => {
      if (ask.req === id) this.dropAsk(askId);
    });
    return pending;
  }

  /** Hands a file to the backend of an account, for one command to use. */
  stage(file: Blob, account?: string, signIn?: string): Promise<FileRef> {
    return this.transport.stage(account, file, signIn);
  }

  /**
   * Drops a file staged for a command that will not take it, or may not
   * have: safe to call for one a command took.
   */
  discard(file: FileRef, account?: string): void {
    this.transport.discard?.(account, file);
  }

  /** Opens a stream. The returned function closes it. */
  subscribe<S extends StreamName>(
    stream: S,
    params: Streams[S]['params'],
    account: string | undefined,
    sink: StreamSink<S>,
    signIn?: string
  ): () => void {
    const open: OpenStream = { account, signIn, stream, params, sink, nextSeq: 0 };
    const { frozen } = this;
    if (frozen) {
      // Never reaches the backend: it ends at once, saying why.
      queueMicrotask(() => sink.end(frozen));
      return () => undefined;
    }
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
      // Parked until the new connection is known to speak this protocol.
      if (this.parked.delete(open)) return;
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
      signIn: open.signIn,
      stream: open.stream,
      params: open.params,
    });
    return id;
  }

  private receive(down: Down) {
    switch (down.t) {
      case 'res': {
        const pending = this.settle(down.id);
        if (!pending) break;
        if (down.ok) pending.resolve(down.result);
        else pending.reject(new BackendError(down.error));
        break;
      }
      case 'working':
        this.wait(down.id);
        break;
      case 'snap':
      case 'diff': {
        const open = this.streams.get(down.sub);
        if (!open) break;
        if (down.seq !== open.nextSeq) {
          // A message went missing. Start over with a fresh snapshot, except
          // for a stream that cannot start over: a call's opened again would
          // be a new driver under a widget that agreed with the old one.
          this.streams.delete(down.sub);
          this.transport.send({ t: 'unsub', id: down.sub });
          if (open.stream === 'call') {
            open.sink.end(
              new BackendError({ code: 'internal', message: 'the call lost a message' })
            );
            break;
          }
          open.sink.gap?.();
          open.nextSeq = 0;
          this.open(open);
          break;
        }
        open.nextSeq += 1;
        try {
          if (down.t === 'snap') open.sink.snapshot(down.data, down.partial === true);
          else open.sink.diff(down.ops);
        } catch (error) {
          this.threw(down.sub, open, error);
        }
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
      case 'ask':
        this.ask(down.id, down.req, { kind: down.kind, data: down.data } as Ask);
        break;
      case 'unask':
        this.dropAsk(down.id);
        break;
      default:
    }
  }

  /** A stream whose worker is gone opens again; a call's cannot (see `receive`). */
  private startOver(sub: number) {
    const open = this.streams.get(sub);
    if (!open || this.frozen) return;
    this.streams.delete(sub);
    if (open.stream === 'call') {
      open.sink.end(
        new BackendError({ code: 'network', message: 'the backend of the call is gone' })
      );
      return;
    }
    open.sink.gap?.();
    open.nextSeq = 0;
    this.open(open);
  }

  /**
   * A message of a stream threw as it was taken in: the stream starts over
   * with a fresh snapshot, as after a message that went missing, instead of
   * going on from a state it does not have. One that keeps throwing ends.
   */
  private threw(sub: number, open: OpenStream, error: unknown) {
    // eslint-disable-next-line no-param-reassign
    open.threw = (open.threw ?? 0) + 1;
    diagnostics.note('stream-take-in-threw', {
      stream: open.stream,
      times: open.threw,
      said: String(error).slice(0, 120),
    });
    // eslint-disable-next-line no-console
    console.error(error);
    if (this.streams.get(sub) !== open) return;
    this.streams.delete(sub);
    this.transport.send({ t: 'unsub', id: sub });
    if (open.threw >= THROWS_BEFORE_END || open.stream === 'call') {
      open.sink.end(
        new BackendError({ code: 'internal', message: `the stream could not be shown: ${error}` })
      );
      return;
    }
    open.sink.gap?.();
    // eslint-disable-next-line no-param-reassign
    open.nextSeq = 0;
    this.open(open);
  }

  private ask(id: number, req: number, ask: Ask) {
    const pending = this.pending.get(req);
    const onAsk = pending?.onAsk;
    if (!pending || !onAsk) {
      this.transport.send({ t: 'answer', id, result: null });
      return;
    }
    const abort = new AbortController();
    this.asks.set(id, { req, abort });
    // The user takes the time they need: the command waits on them.
    pending.asking += 1;
    this.wait(req);
    const answer = (result: AskAnswer | null) => {
      if (abort.signal.aborted) return;
      this.dropAsk(id, false);
      this.transport.send({ t: 'answer', id, result });
    };
    onAsk(ask, abort.signal).then(answer, () => answer(null));
  }

  /** The question is answered, or no longer needs to be (`abort`). */
  private dropAsk(id: number, abort = true) {
    const ask = this.asks.get(id);
    if (!ask) return;
    this.asks.delete(id);
    if (abort) ask.abort.abort();
    const pending = this.pending.get(ask.req);
    if (!pending) return;
    pending.asking -= 1;
    // The backend goes on from here: its silence counts again.
    this.wait(ask.req);
  }
}
