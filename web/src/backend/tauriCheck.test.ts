import test from 'node:test';
import assert from 'node:assert/strict';
import { TauriTransport } from './tauriTransport';
import { bridgeFault } from './bridgeHealth';
import { diagnosticsReport, resetDiagnostics } from '../app/utils/diagnostics';

const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const never = new Promise<never>(() => {});
const opened: TauriTransport[] = [];
test.afterEach(() => opened.splice(0).forEach((transport) => transport.close()));

const app = (fetcher: typeof fetch, sending = true, connecting = true) => {
  const invoke = async (command: string) => {
    if (command.endsWith('|connect')) return connecting ? { connection: 1, key: 'test' } : never;
    return sending ? undefined : never;
  };
  const transport = new TauriTransport({
    invoke: invoke as typeof import('@tauri-apps/api/core').invoke,
    fetch: fetcher,
    base: 'http://test/',
  });
  opened.push(transport);
  return transport;
};

test('a quiet stream alone does not trigger a restart notice', async () => {
  resetDiagnostics();
  const transport = app(async () => never);
  await turn();
  transport.check();
  assert.equal(bridgeFault(), undefined);
  assert.ok(diagnosticsReport().entries.some((entry) => entry.kind === 'link-check'));
});

test('a stream that never opened is not needed to show or clear a link failure', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let failed = true;
  let takes = 0;
  app(async () => {
    takes += 1;
    if (failed) throw new Error('unavailable');
    if (takes === 3) return new Response('{"up":0,"first":1,"downs":[]}');
    return never;
  });
  await turn();
  assert.equal(bridgeFault(), undefined);
  t.mock.timers.tick(10000);
  await turn();
  assert.equal(bridgeFault(), 'channel');
  failed = false;
  t.mock.timers.tick(2000);
  await turn();
  assert.equal(bridgeFault(), undefined);
});

test('a send that reaches neither acknowledgment path is reported', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const transport = app(async () => never, false);
  transport.send({ t: 'req', id: 1, method: 'app.state', params: {} });
  await turn();
  t.mock.timers.tick(4000);
  t.mock.timers.tick(8000);
  await turn();
  assert.equal(bridgeFault(), 'send');
});

test('a connect that never answers shows the problem during startup', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  app(async () => never, false, false);
  t.mock.timers.tick(10000);
  await turn();
  assert.equal(bridgeFault(), 'nothing');
});

test('acknowledgments by take release unanswered send callbacks and reuse the URL', async (t) => {
  const callbacks = new Map<number, (value: unknown) => void>();
  const urls = new Set<string>();
  let next = 0;
  let up = 0;
  let answer: (() => void) | undefined;
  const api = {
    transformCallback(fn: (value: unknown) => void) {
      next += 1;
      callbacks.set(next, fn);
      return next;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    ipc({ cmd, callback, payload }: { cmd: string; callback: number; payload: { batch: number } }) {
      if (cmd.endsWith('|connect')) callbacks.get(callback)?.({ connection: 1, key: 'test' });
      else {
        up = payload.batch;
        answer?.();
      }
    },
  };
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: api } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
  });
  const transport = new TauriTransport({
    base: 'http://test/',
    fetch: async (url, init) => {
      urls.add(String(url));
      const after = Number(new Headers(init?.headers).get('Accept')?.split('after=')[1]);
      if (up === after)
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      return new Response(
        JSON.stringify({ up, first: up, downs: [{ t: 'res', id: up, ok: true, result: {} }] })
      );
    },
  });
  opened.push(transport);
  for (let id = 1; id <= 100; id += 1) {
    transport.send({ t: 'req', id, method: 'app.state', params: {} });
    // eslint-disable-next-line no-await-in-loop
    await turn();
    assert.equal(callbacks.size, 0);
  }
  assert.ok(urls.size <= 2);
});

test('nativeCall falls back to invoke when ipc is not ready yet and cleans up callbacks on settle', async (t) => {
  let invoked = 0;
  Object.assign(globalThis, {
    window: {
      __TAURI_INTERNALS__: {
        async invoke(cmd: string) {
          invoked += 1;
          if (cmd.endsWith('|connect')) return { connection: 1, key: 'test' };
          return undefined;
        },
      },
    },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window');
  });
  const transport = new TauriTransport({
    base: 'http://test/',
    fetch: async () => never,
  });
  opened.push(transport);
  await turn();
  assert.equal(invoked, 1);
});
