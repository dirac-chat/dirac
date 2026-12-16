import test from 'node:test';
import assert from 'node:assert/strict';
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
    const after = Number(new URL(url).searchParams.get('after'));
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
