import test from 'node:test';
import assert from 'node:assert/strict';
import { ServerTransport } from './serverTransport';
import { BackendClient } from './client';
import type { Down } from './protocol.gen';
import { withRead } from '../app/features/room/timelineRead';

/** Stands in for the browser's socket, keeping what it is sent. */
class FakeSocket {
  // eslint-disable-next-line no-use-before-define
  static made: FakeSocket[] = [];

  readyState = 0;

  sent: string[] = [];

  onopen: (() => void) | null = null;

  onmessage: ((event: { data: unknown }) => void) | null = null;

  onclose: (() => void) | null = null;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeSocket.made.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  drop() {
    this.readyState = 3;
    this.onclose?.();
  }

  deliver(downs: Down[]) {
    this.onmessage?.({ data: JSON.stringify(downs) });
  }

  sentUps() {
    return this.sent.filter((s) => s !== 'ping').map((s) => JSON.parse(s));
  }
}

const transport = (onReconnected?: () => void, signedIn = true) =>
  new ServerTransport({
    url: 'ws://server.example/_dirac/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: (async () => ({ status: signedIn ? 204 : 401 })) as unknown as typeof fetch,
    onReconnected,
  });

const tick = (ms = 0) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

test('messages wait for the socket, then go in order', () => {
  FakeSocket.made = [];
  const t = transport();
  t.send({ t: 'req', id: 1, method: 'app.hello', params: {} });
  const [socket] = FakeSocket.made;
  assert.equal(socket.sent.length, 0);
  socket.open();
  t.send({ t: 'req', id: 2, method: 'app.state', params: {} });
  assert.deepEqual(
    socket.sentUps().map((up) => up.id),
    [1, 2]
  );
  t.close();
});

test('a batch from the server reaches the client message by message', () => {
  FakeSocket.made = [];
  const t = transport();
  const got: Down[] = [];
  t.onMessage = (down) => got.push(down);
  FakeSocket.made[0].open();
  FakeSocket.made[0].deliver([
    { t: 'res', id: 1, ok: true, result: null },
    { t: 'event', kind: 'x', data: null },
  ] as Down[]);
  FakeSocket.made[0].onmessage?.({ data: 'pong' });
  assert.deepEqual(
    got.map((d) => d.t),
    ['res', 'event']
  );
  t.close();
});

const flushMicrotasks = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

test('a lost socket fails what was on its way, opens again, and the client reopens its streams', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeSocket.made = [];
  let reconnected = 0;
  const t = transport(() => {
    reconnected += 1;
  });
  const client = new BackendClient(t);
  const first = FakeSocket.made[0];
  first.open();
  const snapshots: unknown[] = [];
  let gaps = 0;
  client.subscribe('accounts', {}, undefined, {
    snapshot: (data) => snapshots.push(data),
    diff: () => undefined,
    gap: () => {
      gaps += 1;
    },
    end: () => assert.fail('the stream must not end'),
  });
  const sub = first.sentUps().find((up) => up.t === 'sub');
  first.deliver([{ t: 'snap', sub: sub.id, seq: 0, data: [] }] as Down[]);
  const pending = client.request('app.state', {});
  first.drop();
  await assert.rejects(pending, (error: Error & { code?: string }) => error.code === 'network');
  // Asked while the socket is down: sent once it is back.
  const later = client.request('app.state', {});
  ctx.mock.timers.tick(300);
  await flushMicrotasks();
  const second = FakeSocket.made[1];
  assert.ok(second, 'the socket is opened again');
  second.open();
  assert.equal(reconnected, 1);
  assert.equal(gaps, 1);
  // The streams open again once the server is known to speak this protocol.
  const hello = second.sentUps().find((up) => up.t === 'req' && up.method === 'app.hello');
  assert.ok(hello, 'the client asks which protocol the server speaks');
  assert.equal(
    second.sentUps().find((up) => up.t === 'sub'),
    undefined,
    'no stream opens before the answer'
  );
  second.deliver([
    { t: 'res', id: hello.id, ok: true, result: { protocolVersion: 0, capabilities: [] } },
  ] as Down[]);
  await Promise.resolve();
  const ups = second.sentUps();
  const resub = ups.find((up) => up.t === 'sub');
  assert.equal(resub.stream, 'accounts');
  const req = ups.find((up) => up.t === 'req' && up.method !== 'app.hello');
  assert.equal(req.method, 'app.state');
  second.deliver([
    { t: 'snap', sub: resub.id, seq: 0, data: [] },
    { t: 'res', id: req.id, ok: true, result: { lastActive: null } },
  ] as Down[]);
  assert.equal(snapshots.length, 2);
  await later;
  t.close();
});

test('a command that ran out before it left the page says that it was not done', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeSocket.made = [];
  const t = transport();
  const client = new BackendClient(t);
  const codeOf = (asked: Promise<unknown>) =>
    asked.then(
      () => undefined,
      (error: Error & { code?: string }) => error.code
    );
  const waiting = codeOf(client.request('app.state', {}, undefined, { silenceMs: 5_000 }));
  ctx.mock.timers.tick(5_000);
  assert.equal(await waiting, 'network');
  const [socket] = FakeSocket.made;
  socket.open();
  assert.deepEqual(socket.sentUps(), [], 'nor is it done later');
  // The server has this one, and may have done it.
  const given = codeOf(client.request('app.state', {}, undefined, { silenceMs: 5_000 }));
  ctx.mock.timers.tick(5_000);
  assert.equal(await given, 'timeout');
  t.close();
});

test('a read that waits for the socket says how long ago its message was seen as it goes out', (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  FakeSocket.made = [];
  const t = transport();
  const client = new BackendClient(t);
  const read = { eventId: '$seen', offered: false, at: Date.now() };
  const params = {
    roomId: '!room',
    focus: { t: 'live' as const },
    showHidden: false,
    private: false,
  };
  ctx.mock.timers.tick(1_000);
  client.request('timeline.markRead', withRead(params, read)).catch(() => undefined);
  ctx.mock.timers.tick(9_000);
  const [socket] = FakeSocket.made;
  socket.open();
  const sent = socket.sentUps().find((up) => up.method === 'timeline.markRead');
  assert.deepEqual(sent.params, { ...params, upTo: '$seen', seenAgo: 10_000 });
  t.close();
});

test('a browser the server no longer knows goes to sign in', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeSocket.made = [];
  let signedOut = 0;
  const t = new ServerTransport({
    url: 'ws://server.example/_dirac/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: (async () => ({ status: 401 })) as unknown as typeof fetch,
    onSignedOut: () => {
      signedOut += 1;
    },
  });
  FakeSocket.made[0].open();
  FakeSocket.made[0].drop();
  ctx.mock.timers.tick(300);
  await flushMicrotasks();
  assert.equal(signedOut, 1);
  assert.equal(FakeSocket.made.length, 1, 'no new socket is opened');
  t.close();
});

test('an open page asks after its session now and then, so its cookie is renewed', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  FakeSocket.made = [];
  const asked: string[] = [];
  let signedOut = 0;
  const t = new ServerTransport({
    url: 'ws://server.example/_dirac/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: (async (url: string) => {
      asked.push(url);
      return { status: 204 };
    }) as unknown as typeof fetch,
    keepSessionEveryMs: 20,
    onSignedOut: () => {
      signedOut += 1;
    },
  });
  FakeSocket.made[0].open();
  ctx.mock.timers.tick(70);
  await Promise.resolve();
  assert.ok(asked.length >= 2, `asked ${asked.length} times`);
  assert.ok(asked.every((url) => url.endsWith('/session')));
  assert.equal(signedOut, 0);
  t.close();
  const after = asked.length;
  ctx.mock.timers.tick(50);
  await Promise.resolve();
  assert.equal(asked.length, after, 'a closed transport stops asking');
});

test('a file fails as one to hand over again while the server is away or starts again', async () => {
  FakeSocket.made = [];
  let answers: number[] = [];
  const t = new ServerTransport({
    url: 'ws://server.example/_dirac/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: (async (url: string) => {
      if (url.endsWith('/discard')) return { ok: true, status: 204 };
      const status = answers.shift() ?? 200;
      return {
        ok: status === 200,
        status,
        text: async () => `answered ${status}`,
        json: async () => ({ id: 'server-a' }),
      };
    }) as unknown as typeof fetch,
  });
  const codeOf = (file: Blob, ...statuses: number[]) => {
    answers = statuses;
    return t.stage(undefined, file).then(
      () => 'staged',
      (error: Error & { code?: string }) => error.code ?? error.message
    );
  };
  const small = new Blob(['x']);
  const big = new Blob([new Uint8Array(9 * 1024 * 1024)]);
  assert.equal(await codeOf(small, 502), 'network');
  assert.equal(await codeOf(small, 503), 'network');
  assert.equal(await codeOf(big, 200, 504), 'network');
  // Started again after the first part, it knows nothing of the file.
  assert.equal(await codeOf(big, 200, 404), 'network');
  // A refusal is one.
  assert.equal(await codeOf(small, 404), 'answered 404');
  assert.equal(await codeOf(small, 413), 'answered 413');
  assert.equal(await codeOf(small, 500), 'answered 500');
  assert.equal(await codeOf(big), 'staged');
  t.close();
});

test('a file the page gives up on is dropped on the server, begun or whole', async () => {
  FakeSocket.made = [];
  const asked: { url: string; headers?: Record<string, string>; body?: unknown }[] = [];
  let parts = 0;
  const t = new ServerTransport({
    url: 'ws://server.example/_dirac/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      asked.push({
        url,
        headers: init?.headers as Record<string, string> | undefined,
        body: init?.body,
      });
      if (url.endsWith('/discard')) return { ok: true, status: 204 };
      parts += 1;
      // The second part fails: the server still holds the first.
      if (parts === 2) return { ok: false, status: 500, text: async () => 'full' };
      return { ok: true, status: 200, json: async () => ({ id: 'server-a' }) };
    }) as unknown as typeof fetch,
  });
  const big = new Blob([new Uint8Array(9 * 1024 * 1024)]);
  await assert.rejects(t.stage(undefined, big), /full/);
  // The first part says how large the whole is, as in the app.
  assert.equal(asked[0].headers?.['Dirac-Stage-Size'], String(big.size));
  const dropped = asked.filter(({ url }) => url.endsWith('/discard'));
  assert.deepEqual(
    dropped.map(({ body }) => body),
    [JSON.stringify({ id: 'server-a' })]
  );
  // A whole file a command will not take.
  t.discard(undefined, { id: 'server-b' });
  const last = asked[asked.length - 1];
  assert.equal(last?.url, '/_dirac/discard');
  assert.equal(last?.body, JSON.stringify({ id: 'server-b' }));
  t.close();
});
