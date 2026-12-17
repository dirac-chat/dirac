import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendClient } from './client';
import { TauriTransport } from './tauriTransport';
import type { Down, Up } from './protocol.gen';

/**
 * A stand-in for the app's host (`backend/host-tauri/src/link.rs`): it
 * numbers its messages and keeps them until a request names a later one,
 * and handles each batch number once. Each fault the tests make is one the
 * way between page and backend can have on a phone.
 */
class Host {
  /** Every message for the page; message n is `downs[n - 1]`. */
  readonly downs: Down[] = [];

  /** The messages the backend handled, in order. */
  readonly handled: Up[] = [];

  up = 0;

  connections = 0;

  /** How the next `send` calls go: answered, run but never answered, or lost on the way. */
  sends: Array<'ok' | 'unanswered' | 'lost'> = [];

  /** How the next requests for messages go. */
  takes: Array<'ok' | 'fails' | 'hangs' | 'gone'> = [];

  /** The backend answers no command on its first connection. */
  quietFirst = false;

  private wake: (() => void) | undefined;

  push(down: Down) {
    this.downs.push(down);
    this.wake?.();
  }

  /** Answers every command, as the backend would. */
  private handle(up: Up) {
    this.handled.push(up);
    if (this.quietFirst && this.connections === 1) return;
    if (up.t === 'req') this.push({ t: 'res', id: up.id, ok: true, result: null } as Down);
  }

  invoke = (async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd.endsWith('|connect')) {
      this.connections += 1;
      this.up = 0;
      this.downs.length = 0;
      return { connection: this.connections, key: `key-${this.connections}` };
    }
    const how = this.sends.shift() ?? 'ok';
    if (how === 'lost') return new Promise(() => {});
    const batch = args?.batch as number;
    if (batch > this.up) {
      this.up = batch;
      (args?.messages as Up[]).forEach((up) => this.handle(up));
    }
    if (how === 'unanswered') return new Promise(() => {});
    return undefined;
  }) as unknown as ConstructorParameters<typeof TauriTransport>[0] extends infer O
    ? O extends { invoke?: infer I }
      ? I
      : never
    : never;

  /** Requests for messages made so far. */
  taken = 0;

  /** The app is off screen: requests that do not say `prompt` are held. */
  offScreen = false;

  /** The requests for messages that said `prompt`. */
  prompts = 0;

  fetch = (async (url: string, init?: RequestInit) => {
    this.taken += 1;
    const after = Number(new Headers(init?.headers).get('Accept')?.split('after=')[1]);
    const how = this.takes.shift() ?? 'ok';
    const prompt = new URL(url).searchParams.get('prompt') === '1';
    if (prompt) this.prompts += 1;
    if (this.offScreen && !prompt) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        });
      });
    }
    if (how === 'gone') return new Response('"gone"', { status: 410 });
    if (how === 'hangs') {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason);
        });
      });
    }
    if (this.downs.length <= after) {
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        setTimeout(resolve, 20);
      });
    }
    // The answer is made; this one is lost on its way to the page.
    if (how === 'fails') throw new TypeError('Failed to fetch');
    const body = { first: after + 1, up: this.up, downs: this.downs.slice(after) };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

const opened: TauriTransport[] = [];
test.afterEach(() => opened.splice(0).forEach((transport) => transport.close()));

const open = (host: Host) => {
  const transport = new TauriTransport({
    invoke: host.invoke,
    fetch: host.fetch,
    base: 'http://dirac-media.localhost/',
    resendMs: 30,
    takeDeadlineMs: 60,
    retakeMaxMs: 10,
  });
  const received: Down[] = [];
  transport.onMessage = (down) => received.push(down);
  opened.push(transport);
  return { transport, received };
};

const until = async (what: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('timed out');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
};

const req = (id: number): Up => ({ t: 'req', id, method: 'app.state', params: {} } as Up);
const answered = (received: Down[]) =>
  received.filter((down) => down.t === 'res').map((down) => (down as { id: number }).id);

test('a lost answer to a request for messages is asked for again, and nothing comes twice', async () => {
  const host = new Host();
  host.takes = ['ok', 'fails', 'fails'];
  const { transport, received } = open(host);
  transport.send(req(1));
  transport.send(req(2));
  await until(() => answered(received).length === 2);
  transport.send(req(3));
  await until(() => answered(received).length === 3);
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
  assert.deepEqual(answered(received), [1, 2, 3]);
});

test('a request for messages that never answers is given up on and made again', async () => {
  const host = new Host();
  host.takes = ['hangs'];
  const { transport, received } = open(host);
  transport.send(req(1));
  await until(() => answered(received).length === 1);
  assert.deepEqual(answered(received), [1]);
});

test('a message that throws when taken in holds up none after it', async () => {
  const host = new Host();
  const { transport, received } = open(host);
  transport.onMessage = (down) => {
    if (down.t === 'res' && down.id === 1) throw new Error('a sink failed');
    received.push(down);
  };
  transport.send(req(1));
  transport.send(req(2));
  await until(() => answered(received).length === 1);
  transport.send(req(3));
  await until(() => answered(received).length === 2);
  assert.deepEqual(answered(received), [2, 3]);
});

test('a batch whose call is never answered is acknowledged by the messages, and the next goes on', async () => {
  const host = new Host();
  host.sends = ['unanswered'];
  const { transport, received } = open(host);
  transport.send(req(1));
  await until(() => answered(received).length === 1);
  transport.send(req(2));
  await until(() => answered(received).length === 2);
  assert.deepEqual(
    host.handled.map((up) => (up as { id: number }).id),
    [1, 2]
  );
});

test('a batch whose call is lost is sent again and run once', async () => {
  const host = new Host();
  // Lost on the way, then run with its answer lost, then answered: the
  // backend has it after the second sending and runs it only then.
  host.sends = ['lost', 'unanswered', 'ok'];
  host.takes = ['hangs', 'hangs', 'hangs'];
  const { transport, received } = open(host);
  transport.send(req(1));
  await until(() => answered(received).length === 1);
  transport.send(req(2));
  await until(() => answered(received).length === 2);
  assert.deepEqual(
    host.handled.map((up) => (up as { id: number }).id),
    [1, 2]
  );
});

test('a lost connection connects again: what was not sent goes once, what may have run says so', async () => {
  const host = new Host();
  // Batch 1 runs, but no word of it comes back; then the page hears that
  // the connection is gone.
  host.quietFirst = true;
  host.sends = ['unanswered', 'lost'];
  host.takes = ['hangs', 'gone'];
  const { transport, received } = open(host);
  let reattached = 0;
  transport.onReattached = () => {
    reattached += 1;
  };
  transport.send(req(1));
  transport.send(req(2));
  await until(() => reattached === 1);
  await until(() => answered(received).length === 2);
  const one = received.find((down) => down.t === 'res' && down.id === 1) as {
    ok: boolean;
    error?: { code: string };
  };
  assert.equal(one.ok, false);
  assert.equal(one.error?.code, 'timeout');
  assert.deepEqual(
    host.handled.map((up) => (up as { id: number }).id),
    [1, 2]
  );
});

test('a page in the background asks for nothing until it is shown or waits for an answer', async () => {
  const host = new Host();
  let hidden = true;
  let shown: (() => void) | undefined;
  const transport = new TauriTransport({
    invoke: host.invoke,
    fetch: host.fetch,
    base: 'http://dirac-media.localhost/',
    quietWhenHidden: true,
    hidden: () => hidden,
    onShown: (listener) => {
      shown = listener;
    },
  });
  opened.push(transport);
  const received: Down[] = [];
  transport.onMessage = (down) => received.push(down);
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  assert.equal(host.taken, 0);
  // A command waits for its answer: the page asks, hidden or not.
  transport.send(req(1));
  await until(() => answered(received).length === 1);
  // Its answer came: quiet again, while the backend goes on sending.
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  const quiet = host.taken;
  host.push({ t: 'event', kind: 'later', data: null } as unknown as Down);
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  assert.ok(host.taken <= quiet + 1);
  assert.equal(received.length, 1);
  // Shown again: what was kept arrives.
  hidden = false;
  shown?.();
  await until(() => received.length === 2);
});

test('off screen, a call that opens has its messages at once', async () => {
  const host = new Host();
  host.offScreen = true;
  const { transport, received } = open(host);
  await until(() => host.taken === 1);
  host.push({ t: 'event', kind: 'quiet', data: null } as Down);
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  assert.equal(received.length, 0, 'a held request was answered');
  transport.send({ t: 'sub', id: 7, stream: 'call', params: {} } as unknown as Up);
  await until(() => received.length === 1);
  assert.equal(host.prompts > 0, true);
  host.push({ t: 'snap', sub: 7, seq: 1, data: {} } as Down);
  await until(() => received.length === 2);
});

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

test('a timed out write cannot first arrive after retry, even in a mixed batch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  host.sends = Array(5).fill('lost');
  const transport = new TauriTransport({
    invoke: host.invoke,
    fetch: host.fetch,
    base: 'http://test/',
  });
  opened.push(transport);
  const client = new BackendClient(transport);
  const remove = () => client.request('room.leave', { roomId: '!a:b' });
  const first = assert.rejects(remove(), { code: 'timeout' });
  transport.send(req(100));
  await turn();
  [4000, 8000, 16000, 30000, 2000].forEach((ms) => t.mock.timers.tick(ms));
  await first;
  assert.equal(host.sends.length, 0);
  const retry = remove();
  t.mock.timers.tick(30000);
  await turn();
  assert.deepEqual(
    host.handled.map((up) => up.id),
    [100, 2]
  );
  await retry;
});

test('closing a transport releases its listener and aborts its pending take', async () => {
  let signal: AbortSignal | undefined;
  let listening = false;
  const host = new Host();
  const transport = new TauriTransport({
    invoke: host.invoke,
    base: 'http://test/',
    onShown: () => {
      listening = true;
      return () => {
        listening = false;
      };
    },
    fetch: async (_, init) => {
      signal = init?.signal ?? undefined;
      return new Promise(() => {});
    },
  });
  await turn();
  transport.close();
  assert.equal(signal?.aborted, true);
  assert.equal(listening, false);
});

test('a replaced page never reclaims its window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  host.fetch = async () => {
    host.taken += 1;
    return new Response(null, { status: 409 });
  };
  open(host);
  await turn();
  t.mock.timers.tick(60000);
  await turn();
  assert.equal(host.taken, 1);
  assert.equal(host.connections, 1);
});

test('a held take is replaced before the command expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  host.takes = ['hangs'];
  const transport = new TauriTransport({
    invoke: host.invoke,
    fetch: host.fetch,
    base: 'http://test/',
  });
  opened.push(transport);
  const received: Down[] = [];
  transport.onMessage = (down) => received.push(down);
  transport.send(req(1));
  await turn();
  t.mock.timers.tick(31000);
  await turn();
  t.mock.timers.tick(2000);
  await turn();
  assert.deepEqual(answered(received), [1]);
});

test('a lost connect answer is retried and a late answer cannot start another loop', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  let resolve!: (value: unknown) => void;
  let attempts = 0;
  const real = host.invoke;
  host.invoke = (async (...args: Parameters<typeof real>) => {
    attempts += 1;
    if (attempts === 1)
      return new Promise<unknown>((done) => {
        resolve = done;
      });
    return real(...args);
  }) as typeof real;
  open(host);
  await turn();
  t.mock.timers.tick(10000);
  await turn();
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(attempts, 2);
  resolve({ connection: 42, key: 'late' });
  await turn();
  assert.equal(host.taken, 1);
});

test('a stalled error body cannot block later takes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  const real = host.fetch;
  let failed = false;
  host.fetch = async (url, init) => {
    if (failed) return real(url, init);
    failed = true;
    const response = new Response(null, { status: 503 });
    response.text = () =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('abort')));
      });
    return response;
  };
  open(host);
  await turn();
  t.mock.timers.tick(1000);
  await turn();
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(host.taken, 1);
});

test('a command can wake a held off-screen take', async () => {
  const host = new Host();
  host.offScreen = true;
  const { transport, received } = open(host);
  await turn();
  transport.send(req(1));
  await turn();
  assert.deepEqual(answered(received), [1]);
  assert.ok(host.prompts);
});

test('an unsent subscription closed while the link waits never goes out', async () => {
  const host = new Host();
  const { transport } = open(host);
  transport.send({ t: 'sub', id: 5, stream: 'accounts', params: {} });
  transport.send({ t: 'unsub', id: 5 });
  await turn();
  assert.deepEqual(host.handled, []);
});

test('loss cancels questions immediately and streams opened meanwhile have one owner', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const host = new Host();
  host.quietFirst = true;
  host.takes = ['ok', 'gone'];
  const { transport } = open(host);
  const client = new BackendClient(transport);
  let signal: AbortSignal | undefined;
  const pending = client
    .request('app.state', {}, undefined, {
      onAsk: async (_, abort) => {
        signal = abort;
        return new Promise(() => {});
      },
    })
    .catch(() => undefined);
  await turn();
  host.push({ t: 'ask', req: 1, id: 1, kind: 'uia', data: {} });
  await turn();
  assert.equal(signal?.aborted, true);
  assert.equal(host.connections, 1);
  const close = client.subscribe('accounts', {}, undefined, { snapshot() {}, diff() {}, end() {} });
  transport.send({ t: 'answer', id: 1, result: null });
  t.mock.timers.tick(1000);
  await turn();
  close();
  assert.deepEqual(
    host.handled.map((up) => up.t),
    ['req', 'req', 'sub', 'unsub']
  );
  client.freeze('done');
  await pending;
});

test('a refused call releases the off-screen hold override', async () => {
  const host = new Host();
  const { transport } = open(host);
  transport.send({ t: 'sub', id: 3, stream: 'call', params: {} });
  await turn();
  host.push({ t: 'res', id: 3, ok: false, error: { code: 'bad_request', message: 'no' } });
  await turn();
  assert.equal(host.prompts, 1);
});

test('repeated backlog losses back off even when each connect answers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const host = new Host();
  host.takes = Array(8).fill('gone');
  open(host);
  await turn();
  const delays = [1000, 2000, 5000, 10000, 30000, 30000];
  for (let index = 0; index < delays.length; index += 1) {
    const delay = delays[index];
    t.mock.timers.tick(delay - 1);
    // eslint-disable-next-line no-await-in-loop
    await turn();
    assert.equal(host.connections, index + 1);
    t.mock.timers.tick(1);
    // eslint-disable-next-line no-await-in-loop
    await turn();
    assert.equal(host.connections, index + 2);
  }
});

test('native away pauses the next take until resume, even without visibilitychange', async () => {
  const host = new Host();
  let resume: (() => void) | undefined;
  const transport = new TauriTransport({
    invoke: host.invoke,
    base: 'http://test/',
    quietWhenHidden: true,
    hidden: () => false,
    onShown: (listener) => {
      resume = listener;
    },
    fetch: async () => {
      host.taken += 1;
      if (host.taken === 1) return new Response('{"up":0,"first":1,"downs":[],"away":true}');
      return new Promise(() => {});
    },
  });
  opened.push(transport);
  await turn();
  assert.equal(host.taken, 1);
  resume?.();
  await turn();
  assert.equal(host.taken, 2);
});

test('an acknowledged command on a lost link fails right away and clears waiting', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const host = new Host();
  host.quietFirst = true;
  let releaseTake: (() => void) | undefined;
  const realFetch = host.fetch;
  let holdFirstConnection = true;
  host.fetch = async (url, init) => {
    const parsed = new URL(String(url));
    if (holdFirstConnection && parsed.searchParams.get('connection') === '1') {
      const prompt = parsed.searchParams.get('prompt') === '1';
      if (!prompt) {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      await new Promise<void>((resolve) => {
        releaseTake = resolve;
      });
      holdFirstConnection = false;
      return new Response('"lost"', { status: 410 });
    }
    return realFetch(url, init);
  };
  const { transport, received } = open(host);
  await turn();
  transport.send(req(1));
  await turn();
  // Batch 1 is already acknowledged by invoke('send'), so inFlight is empty,
  // while req(1) still awaits its reply from the now-doomed first connection.
  assert.equal(host.handled.length, 1);
  assert.ok(releaseTake);
  host.prompts = 0;
  releaseTake();
  await turn();
  assert.deepEqual(answered(received), [1]);
  const one = received.find((down) => down.t === 'res' && down.id === 1) as {
    ok: boolean;
    error?: { code: string };
  };
  assert.equal(one.ok, false);
  assert.equal(one.error?.code, 'timeout');
  // Reconnect must not keep prompt=1 stuck for an already-lost command.
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(host.connections, 2);
  assert.equal(host.prompts, 0);
});

test('a send refused because another page replaced it closes instead of flushing more batches', async () => {
  const host = new Host();
  let sends = 0;
  let rejectFirst!: (error: unknown) => void;
  const realInvoke = host.invoke;
  host.invoke = (async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd.endsWith('|connect')) return realInvoke(cmd, args);
    sends += 1;
    if (sends === 1) {
      return new Promise((_, reject) => {
        rejectFirst = reject;
      });
    }
    return undefined;
  }) as typeof realInvoke;
  let signal: AbortSignal | undefined;
  host.fetch = async (_, init) => {
    signal = init?.signal ?? undefined;
    return new Promise(() => {});
  };
  const { transport, received } = open(host);
  await turn();
  transport.send(req(1));
  await turn();
  // Queued behind batch 1 while batch 1 is in flight.
  transport.send(req(2));
  rejectFirst('the page that sent this has been replaced');
  await turn();
  assert.equal(sends, 1);
  assert.equal(signal?.aborted, true);
  assert.deepEqual(answered(received), [1]);
});
