// A backend for the harness pages that answers from fixtures. It speaks the
// real protocol through the real client and replica: the page's components
// open streams and run commands exactly as they do in the app, and only the
// other end of the transport is played here. Fixtures are typed with the
// generated protocol types, so one that drifts from the protocol fails the
// type check (`npm run typecheck`).

import React, { ReactNode, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  BackendClient,
  BackendError,
  CommandName,
  StreamName,
  Transport,
} from '../../src/backend/client';
import {
  AccountSummary,
  AskKind,
  Asks,
  BackendError as BackendErrorData,
  Capability,
  Commands,
  Down,
  FileRef,
  KeyedOp,
  ListOp,
  STREAMS,
  Streams,
  Up,
} from '../../src/backend/protocol.gen';
import {
  ItemOf,
  KeyedStore,
  KeyedStream,
  ListStream,
  Replica,
  ValueStream,
  applyListOp,
  stableKey,
} from '../../src/backend/replica';
import { AccountProvider, BackendProvider, useStreamStatus } from '../../src/backend/hooks';
import { AppBackendProvider } from '../../src/app/components/BackendLoader';
import type { AppBackend } from '../../src/app/state/backend';
import { MediaClientProvider } from '../../src/app/hooks/useMediaClient';
import type { MediaClient } from '../../src/app/utils/media/mediaClient';

type Params<M extends CommandName> = Commands[M]['params'];
type Result<M extends CommandName> = Commands[M]['result'];

/** Answers one command. Throwing a `BackendError` fails it with that error. */
export type CommandHandler<M extends CommandName> = (
  params: Params<M>,
  account: string | undefined,
  requestId: number
) => Result<M> | Promise<Result<M>>;

/** A command the page ran, as the backend received it. */
export type Call = {
  method: string;
  params: unknown;
  account: string | undefined;
};

/** A promise and the functions that settle it, for commands a suite answers. */
export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

export const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** An error as the backend sends it. */
export const backendError = (
  code: BackendErrorData['code'],
  message: string,
  matrix?: BackendErrorData['matrix']
): BackendError => new BackendError({ code, message, matrix });

export const toErrorData = (error: unknown): BackendErrorData => {
  if (error instanceof BackendError) {
    return { code: error.code, message: error.message, matrix: error.matrix };
  }
  return { code: 'internal', message: error instanceof Error ? error.message : String(error) };
};

type Subscription = { id: number; seq: number; client: Transport };

/** One stream's fixture: its state, and the subscriptions open on it. */
abstract class Fixture {
  readonly subs = new Set<Subscription>();

  protected readonly backend: MockBackend;

  private holdSnapshots = false;

  /** Why the backend cannot open the stream now: it ends each subscription at once. */
  refusal: BackendError | undefined;

  constructor(backend: MockBackend) {
    this.backend = backend;
  }

  /** How many subscriptions the page has open on this stream. */
  get open(): number {
    return this.subs.size;
  }

  abstract snapshotData(): unknown;

  begin(sub: Subscription) {
    this.subs.add(sub);
    if (this.refusal) this.end(toErrorData(this.refusal));
    else this.sendSnapshot(sub);
  }

  private sendSnapshot(sub: Subscription) {
    if (this.holdSnapshots) return;
    this.backend.deliver(
      { t: 'snap', sub: sub.id, seq: sub.seq, data: this.snapshotData() },
      sub.client
    );
    // eslint-disable-next-line no-param-reassign
    sub.seq += 1;
  }

  protected broadcastSnapshot() {
    this.subs.forEach((sub) => this.sendSnapshot(sub));
  }

  /** Drops a frame and holds the replacement snapshot until the test releases it. */
  gap() {
    this.holdSnapshots = true;
    Array.from(this.subs).forEach((sub) => {
      this.backend.deliver(
        { t: 'snap', sub: sub.id, seq: sub.seq + 1, data: this.snapshotData() },
        sub.client
      );
    });
  }

  /** Leaves the stream open without a snapshot until `resume`. */
  wait() {
    this.holdSnapshots = true;
  }

  resume() {
    this.holdSnapshots = false;
    this.broadcastSnapshot();
  }

  protected broadcastOps(ops: unknown[]) {
    if (ops.length === 0) return;
    this.subs.forEach((sub) => {
      this.backend.deliver({ t: 'diff', sub: sub.id, seq: sub.seq, ops }, sub.client);
      // eslint-disable-next-line no-param-reassign
      sub.seq += 1;
    });
  }

  /** Ends every open subscription with an error, as a backend that gave up. */
  end(error: BackendErrorData) {
    this.subs.forEach((sub) => this.backend.deliver({ t: 'end', sub: sub.id, error }, sub.client));
    this.subs.clear();
  }
}

export class ValueFixture<S extends ValueStream> extends Fixture {
  private value: Streams[S]['snapshot'];

  constructor(backend: MockBackend, value: Streams[S]['snapshot']) {
    super(backend);
    this.value = value;
  }

  get(): Streams[S]['snapshot'] {
    return this.value;
  }

  /** Replaces the value; open subscriptions get it as a new snapshot. */
  set(value: Streams[S]['snapshot']) {
    this.value = value;
    this.broadcastSnapshot();
  }

  snapshotData(): unknown {
    return this.value;
  }
}

export class KeyedFixture<S extends KeyedStream> extends Fixture {
  private readonly items = new Map<string, ItemOf<S>>();

  private readonly keyField: string;

  constructor(backend: MockBackend, keyField: string, items: ReadonlyArray<ItemOf<S>>) {
    super(backend);
    this.keyField = keyField;
    items.forEach((item) => this.items.set(this.keyOf(item), item));
  }

  private keyOf(item: ItemOf<S>): string {
    return (item as Record<string, unknown>)[this.keyField] as string;
  }

  get(key: string): ItemOf<S> | undefined {
    return this.items.get(key);
  }

  all(): ItemOf<S>[] {
    return Array.from(this.items.values());
  }

  upsert(...values: ItemOf<S>[]) {
    values.forEach((value) => this.items.set(this.keyOf(value), value));
    this.broadcastOps(values.map((value): KeyedOp<ItemOf<S>> => ({ op: 'upsert', value })));
  }

  remove(...keys: string[]) {
    keys.forEach((key) => this.items.delete(key));
    this.broadcastOps(keys.map((key): KeyedOp<ItemOf<S>> => ({ op: 'remove', key })));
  }

  /** Replaces every item; open subscriptions get a new snapshot. */
  reset(values: ReadonlyArray<ItemOf<S>>) {
    this.items.clear();
    values.forEach((value) => this.items.set(this.keyOf(value), value));
    this.broadcastSnapshot();
  }

  snapshotData(): unknown {
    return this.all();
  }
}

export class ListFixture<S extends ListStream> extends Fixture {
  private readonly list: ItemOf<S>[];

  constructor(backend: MockBackend, items: ReadonlyArray<ItemOf<S>>) {
    super(backend);
    this.list = items.slice();
  }

  items(): ItemOf<S>[] {
    return this.list.slice();
  }

  /** Applies list operations here and sends them to open subscriptions. */
  apply(...ops: ListOp<ItemOf<S>>[]) {
    ops.forEach((op) => applyListOp(this.list, op));
    this.broadcastOps(ops);
  }

  /** Replaces the item whose `id` is the given one. */
  replace(id: string, value: ItemOf<S>) {
    const index = this.list.findIndex((item) => (item as { id?: string }).id === id);
    if (index < 0) throw new Error(`No list item ${id}`);
    this.apply({ op: 'set', index, value });
  }

  snapshotData(): unknown {
    return this.list.slice();
  }
}

type AnyFixture = Fixture;

/** The fixture of a stream, by the stream's shape. */
export type FixtureOf<S extends StreamName> = S extends ValueStream
  ? ValueFixture<S>
  : S extends KeyedStream
  ? KeyedFixture<S>
  : S extends ListStream
  ? ListFixture<S>
  : never;

const shapeOf = (fixture: AnyFixture): 'value' | 'keyed' | 'list' => {
  if (fixture instanceof ValueFixture) return 'value';
  if (fixture instanceof KeyedFixture) return 'keyed';
  return 'list';
};

type StreamFactory = (params: unknown, account: string | undefined) => AnyFixture | undefined;

export type MockBackendOptions = {
  /** The account the page acts as. */
  account?: string;
  /** The account's own display name, as the account switcher has it. */
  displayName?: string;
  /** The account is a blank login, as on the sign-in pages. */
  pending?: boolean;
  capabilities?: Capability[];
  /** How long a command or stream message takes to arrive, in milliseconds. */
  latency?: number;
};

/**
 * Plays the backend for a harness page. Commands are answered by handlers,
 * streams by fixtures; anything else fails with `bad_request` and is noted
 * in `unhandled`, which suites check is empty.
 */
export class MockBackend {
  readonly account: string;

  readonly client: BackendClient;

  readonly replica: Replica;

  readonly app: AppBackend;

  /** Every command the page ran, in order. */
  readonly calls: Call[] = [];

  /** Every subscription the page asked for, also of a stream asked for before. */
  readonly subscribed: { stream: string; params: unknown }[] = [];

  /** Commands and streams the page asked for that no fixture answers. */
  readonly unhandled: string[] = [];

  /** How many command answers have reached the page. */
  answered = 0;

  /** What the page answered to the questions it was asked, in order. */
  readonly replies: unknown[] = [];

  /** Whether the page keeps a newer build of the app waiting: see `Transport.hold`. */
  held = false;

  /** Files the page staged, by the reference it got. */
  readonly staged = new Map<string, Blob>();

  private readonly transport: Transport;

  private readonly handlers = new Map<string, CommandHandler<CommandName>>();

  private readonly fixtures = new Map<string, AnyFixture>();

  private readonly factories = new Map<string, StreamFactory>();

  private readonly subscriptions = new Map<
    Transport,
    Map<number, { fixture: AnyFixture; sub: Subscription }>
  >();

  /** Streams that say nothing, or end at once with an error, whatever their fixture. */
  private readonly withheld = new Map<StreamName, BackendErrorData | 'silent'>();

  private readonly mirrors = new Set<string>();

  private readonly latency: number;

  private nextFile = 1;

  private nextAsk = 1;

  /** What waits for the page's answer to a question, by the question's ID. */
  private readonly asking = new Map<number, (answer: unknown) => void>();

  constructor(options: MockBackendOptions = {}) {
    this.account = options.account ?? '@me:example.org';
    this.latency = options.latency ?? 0;
    this.transport = this.connect();
    this.client = new BackendClient(this.transport);
    this.replica = new Replica(this.client);
    const summary: AccountSummary = {
      account: this.account,
      slot: 'slot-1',
      ...(options.pending
        ? { phase: 'pending' }
        : {
            phase: 'ready',
            userId: this.account,
            deviceId: 'MOCKDEVICE',
            homeserver: 'https://matrix.example.org',
            displayName: options.displayName,
          }),
      order: 0,
      sync: options.pending ? 'idle' : 'running',
      unread: { notifications: 0, mentions: 0 },
    };
    this.keyed('accounts', {}, [summary], null);
    this.value('blockedMentions', {}, { users: [] });
    const accounts = this.replica.store(
      'accounts',
      {},
      undefined,
      undefined
    ) as KeyedStore<AccountSummary>;
    this.replica.retain(accounts);
    this.app = {
      client: this.client,
      replica: this.replica,
      accounts,
      lastActive: this.account,
      capabilities: options.capabilities ?? [],
      onLost: () => () => undefined,
    };
  }

  /**
   * A connection to this backend, as a host's transport is one. The page's
   * own client has its own; an app that makes its client itself takes another.
   */
  connect(): Transport {
    const client: Transport = {
      onMessage: () => undefined,
      send: (up) => this.receive(up, client),
      stage: async (_account, file) => this.stage(file),
      hold: (holding) => {
        this.held = holding;
      },
    };
    this.subscriptions.set(client, new Map());
    return client;
  }

  /** Answers a command with a handler. A later handler replaces an earlier one. */
  handle<M extends CommandName>(method: M, handler: CommandHandler<M>): this {
    this.handlers.set(method, handler as unknown as CommandHandler<CommandName>);
    return this;
  }

  /** The commands of one kind the page ran, with their parameters. */
  callsOf<M extends CommandName>(method: M): Params<M>[] {
    return this.calls
      .filter((call) => call.method === method)
      .map((call) => call.params as Params<M>);
  }

  private key(stream: StreamName, params: unknown, account: string | undefined): string {
    return `${account ?? ''}\n${stream}\n${stableKey(params)}`;
  }

  /**
   * The account a fixture belongs to: the page's account by default, null
   * for an app-level stream.
   */
  private accountOf(account: string | null | undefined): string | undefined {
    if (account === null) return undefined;
    return account ?? this.account;
  }

  private add<F extends AnyFixture>(
    stream: StreamName,
    params: unknown,
    account: string | null | undefined,
    fixture: F
  ): F {
    this.fixtures.set(
      this.key(stream, params, this.accountOf(account)),
      this.checked(stream, fixture)
    );
    return fixture;
  }

  /** The fixture, when its shape is the stream's; a mismatch is the harness's bug. */
  private checked<F extends AnyFixture>(stream: StreamName, fixture: F): F {
    const { shape } = STREAMS[stream] as { shape: string };
    if (shapeOf(fixture) !== shape) {
      throw new Error(`The ${stream} stream is ${shape}, not ${shapeOf(fixture)}`);
    }
    return fixture;
  }

  value<S extends ValueStream>(
    stream: S,
    params: Streams[S]['params'],
    value: Streams[S]['snapshot'],
    account?: string | null
  ): ValueFixture<S> {
    return this.add(stream, params, account, new ValueFixture<S>(this, value));
  }

  keyed<S extends KeyedStream>(
    stream: S,
    params: Streams[S]['params'],
    items: ReadonlyArray<ItemOf<S>>,
    account?: string | null
  ): KeyedFixture<S> {
    const meta = STREAMS[stream] as { key: string };
    return this.add(stream, params, account, new KeyedFixture<S>(this, meta.key, items));
  }

  list<S extends ListStream>(
    stream: S,
    params: Streams[S]['params'],
    items: ReadonlyArray<ItemOf<S>>,
    account?: string | null
  ): ListFixture<S> {
    return this.add(stream, params, account, new ListFixture<S>(this, items));
  }

  /**
   * Makes fixtures for a stream on demand, for parameters the suite does
   * not list one by one. Returning undefined leaves the stream unhandled.
   */
  onStream<S extends StreamName>(
    stream: S,
    factory: (
      params: Streams[S]['params'],
      account: string | undefined,
      backend: MockBackend
    ) => FixtureOf<S> | undefined
  ): this {
    this.factories.set(stream, (params, account) =>
      factory(params as Streams[S]['params'], account, this)
    );
    return this;
  }

  /** Has every subscription to a stream wait for ever, or end with `error`. */
  withhold(stream: StreamName, error?: BackendError): this {
    this.withheld.set(stream, error ? toErrorData(error) : 'silent');
    return this;
  }

  /** The fixture of a stream, made by its factory if there is one. */
  fixture<S extends StreamName>(
    stream: S,
    params: Streams[S]['params'],
    account?: string | null
  ): FixtureOf<S> | undefined {
    return this.lookup(stream, params, account) as FixtureOf<S> | undefined;
  }

  /** Has another account see what this one does, but for the fixtures of its own. */
  mirror(account: string): this {
    this.mirrors.add(account);
    return this;
  }

  private lookup(
    stream: StreamName,
    params: unknown,
    account: string | null | undefined
  ): AnyFixture | undefined {
    const resolved = this.accountOf(account);
    const key = this.key(stream, params, resolved);
    let fixture = this.fixtures.get(key);
    if (!fixture && resolved !== undefined && this.mirrors.has(resolved)) {
      return this.lookup(stream, params, this.account);
    }
    if (!fixture) {
      fixture = this.factories.get(stream)?.(params, resolved);
      if (fixture) this.fixtures.set(key, this.checked(stream, fixture));
    }
    return fixture;
  }

  /**
   * The error for a case a handler does not play, such as a request it was
   * not written for. It is listed in `unhandled` like a missing fixture.
   */
  unsupported(what: string): BackendError {
    this.note(what);
    return backendError('bad_request', `Not played here: ${what}`);
  }

  /** Asks the page a question of the command `req`: its answer, or null when it gives up. */
  ask<K extends AskKind>(
    req: number,
    kind: K,
    data: Asks[K]['data']
  ): Promise<Asks[K]['answer'] | null> {
    const id = this.nextAsk;
    this.nextAsk += 1;
    return new Promise((resolve) => {
      this.asking.set(id, (answer) => resolve(answer as Asks[K]['answer'] | null));
      this.deliver({ t: 'ask', id, req, kind, data });
    });
  }

  /** Sends a message to the page, as a real transport would: later, not now. */
  deliver(down: Down, client: Transport = this.transport) {
    setTimeout(() => {
      client.onMessage(down);
      if (down.t === 'res') this.answered += 1;
    }, this.latency);
  }

  private stage(file: Blob): FileRef {
    const id = `staged-${this.nextFile}`;
    this.nextFile += 1;
    this.staged.set(id, file);
    return { id };
  }

  private note(what: string) {
    if (!this.unhandled.includes(what)) this.unhandled.push(what);
    // eslint-disable-next-line no-console
    console.warn(`[mock backend] unhandled: ${what}`);
  }

  private receive(up: Up, client: Transport) {
    switch (up.t) {
      case 'req':
        this.request(up.id, up.method, up.params, up.account, client);
        break;
      case 'sub': {
        this.subscribed.push({ stream: up.stream, params: up.params });
        const withheld = this.withheld.get(up.stream as StreamName);
        if (withheld === 'silent') break;
        if (withheld) {
          this.deliver({ t: 'end', sub: up.id, error: withheld }, client);
          break;
        }
        const fixture = this.lookup(up.stream as StreamName, up.params, up.account ?? null);
        if (!fixture) {
          this.note(`stream ${up.stream} ${stableKey(up.params)}`);
          this.deliver(
            {
              t: 'end',
              sub: up.id,
              error: { code: 'bad_request', message: `No fixture for the ${up.stream} stream` },
            },
            client
          );
          break;
        }
        const sub: Subscription = { id: up.id, seq: 0, client };
        this.subscriptions.get(client)?.set(up.id, { fixture, sub });
        fixture.begin(sub);
        break;
      }
      case 'answer':
        this.replies.push(up.result);
        this.asking.get(up.id)?.(up.result);
        this.asking.delete(up.id);
        break;
      case 'unsub': {
        const open = this.subscriptions.get(client)?.get(up.id);
        if (!open) break;
        open.fixture.subs.delete(open.sub);
        this.subscriptions.get(client)?.delete(up.id);
        break;
      }
      default:
    }
  }

  private request(
    id: number,
    method: string,
    params: unknown,
    account: string | undefined,
    client: Transport
  ) {
    this.calls.push({ method, params, account });
    const handler = this.handlers.get(method);
    if (!handler) {
      this.note(`command ${method}`);
      this.deliver(
        {
          t: 'res',
          id,
          ok: false,
          error: { code: 'bad_request', message: `No fixture for the ${method} command` },
        },
        client
      );
      return;
    }
    Promise.resolve()
      .then(() => handler(params as never, account, id))
      .then(
        (result) => this.deliver({ t: 'res', id, ok: true, result }, client),
        (error) => this.deliver({ t: 'res', id, ok: false, error: toErrorData(error) }, client)
      );
  }
}

/**
 * Media addresses for a harness page: every `mxc://` URI loads one picture
 * of the local fixtures, so nothing reaches a homeserver.
 */
export const fixtureMediaClient = (
  userId: string,
  picture = '/tests/fixtures/pack-media/small.png'
): MediaClient => ({
  getHomeserverUrl: () => 'https://matrix.example.org',
  getUserId: () => userId,
  getAccessToken: () => null,
  mxcUrlToHttp: (mxc) => (mxc.startsWith('mxc://') ? `${window.location.origin}${picture}` : null),
});

/** Keeps the `rooms` stream open, as the client root does in the app. */
function KeepRoomsOpen({ account, children }: { account: string; children: ReactNode }) {
  useStreamStatus('rooms', {}, account);
  return <>{children}</>;
}

/**
 * Gives everything inside the mock backend, as the app gives its own: the
 * backend, the account, a query cache, the `rooms` stream kept open when there is a fixture
 * for it, and a media client when one is given.
 */
export function MockBackendProvider({
  backend,
  media,
  children,
}: {
  backend: MockBackend;
  media?: MediaClient;
  children: ReactNode;
}) {
  let content = children;
  if (media) content = <MediaClientProvider value={media}>{content}</MediaClientProvider>;
  if (backend.fixture('rooms', {})) {
    content = <KeepRoomsOpen account={backend.account}>{content}</KeepRoomsOpen>;
  }
  // The app's query cache, which reads that keep their answer use; a harness
  // may still give its own inside.
  const [queries] = useState(() => new QueryClient());
  return (
    <AppBackendProvider value={backend.app}>
      <BackendProvider replica={backend.replica}>
        <QueryClientProvider client={queries}>
          <AccountProvider account={backend.account}>{content}</AccountProvider>
        </QueryClientProvider>
      </BackendProvider>
    </AppBackendProvider>
  );
}

/** What a suite reads from the page through `window.mockBackend`. */
export type MockBackendView = {
  calls: () => Call[];
  unhandled: () => string[];
  answered: () => number;
  replies: () => unknown[];
  held: () => boolean;
  /** The bytes of every file the page staged, in order. */
  staged: () => Promise<number[][]>;
};

declare global {
  interface Window {
    mockBackend: MockBackendView;
  }
}

/** Lets the suite read the backend's record from the page. */
export const exposeMockBackend = (backend: MockBackend): void => {
  const view: MockBackendView = {
    calls: () => JSON.parse(JSON.stringify(backend.calls)),
    unhandled: () => backend.unhandled.slice(),
    answered: () => backend.answered,
    replies: () => JSON.parse(JSON.stringify(backend.replies)),
    held: () => backend.held,
    staged: () =>
      Promise.all(
        [...backend.staged.values()].map(async (file) =>
          Array.from(new Uint8Array(await file.arrayBuffer()))
        )
      ),
  };
  window.mockBackend = view;
};
