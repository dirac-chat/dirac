/* eslint-disable class-methods-use-this, max-classes-per-file */
// What the script of the backend workers does with its tabs, on a backend
// that only writes down what it is told.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const calls: unknown[][] = [];
let letStart: () => void = () => undefined;
const mayStart = new Promise<void>((resolve) => {
  letStart = resolve;
});

class FakeBackend {
  static async start() {
    await mayStart;
    return new FakeBackend();
  }

  watchRenewals = () => undefined;

  renewingSession = () => false;

  shutdown = async () => undefined;

  connect = (id: number) => calls.push(['connect', id]);

  disconnect = (id: number) => calls.push(['disconnect', id]);

  receive = (id: number, message: unknown) =>
    calls.push(['receive', id, (message as { t: string }).t]);
}

const MODULE = 'fake:dirac-host-web';
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'dirac-host-web'
      ? { url: MODULE, format: 'module', shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) => {
    if (url === MODULE) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default async () => undefined;
          export const { Worker } = globalThis.fakeHostWeb;
          export const attachIndex = () => undefined;
          export const detachIndex = () => undefined;
          export const failIndex = () => undefined;`,
      };
    }
    const loaded = next(url, context);
    // The bundler gives every module this.
    return url.endsWith('/src/backend/worker.ts')
      ? { ...loaded, source: `import.meta.env = {};${String(loaded.source)}` }
      : loaded;
  },
});

/**
 * The locks the tabs hold, and the worker's own, which a worker of an older
 * build holds, until each is let go of.
 */
const heldLocks = new Map<string, () => void>();
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    request: async (name: string, ...rest: unknown[]) => {
      const run = rest[rest.length - 1] as () => unknown;
      await new Promise<void>((resolve) => {
        heldLocks.set(name, resolve);
      });
      return run();
    },
  },
});

/** Where the workers of every build hear each other. */
let hears: (message: unknown) => void = () => undefined;
class FakeChannel {
  set onmessage(listener: (event: { data: unknown }) => void) {
    hears = (data) => listener({ data });
  }

  postMessage = () => undefined;
}

Object.assign(globalThis, {
  fakeHostWeb: { Worker: FakeBackend },
  BroadcastChannel: FakeChannel,
  name: 'dirac-account-one',
  onconnect: null,
  addEventListener: () => undefined,
  close: () => undefined,
});

class FakePort {
  onmessage: ((event: { data: unknown; ports: [] }) => void) | null = null;

  sent: unknown[] = [];

  postMessage(message: unknown) {
    this.sent.push(message);
  }

  says(data: unknown) {
    this.onmessage?.({ data, ports: [] });
  }
}

const settled = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

const tab = (lock: string) => {
  const port = new FakePort();
  (globalThis as unknown as { onconnect: (event: unknown) => void }).onconnect({ ports: [port] });
  port.says({ t: 'attach', lock });
  return port;
};

test('a tab hears that an older version holds the start up, and when it lets go', async () => {
  await import('./worker');
  const waits = tab('tab-waits');
  await settled();
  hears({ waitsForCall: true });
  assert.deepEqual(waits.sent, [{ t: 'blocked', call: true, sends: false }]);
  heldLocks.get('dirac-worker:dirac-account-one')?.();
  await settled();
  assert.deepEqual(waits.sent.slice(1), [{ t: 'unblocked' }]);
  // What the older one still says comes too late.
  hears({ waitsForSends: true });
  assert.equal(waits.sent.length, 2);
  heldLocks.get('tab-waits')?.();
  await settled();
});

test('a tab that closes while the backend starts leaves nothing open in it', async () => {
  const left = tab('tab-left');
  left.says({ t: 'sub', id: 1 });
  left.says({ t: 'req', id: 2 });
  tab('tab-stays').says({ t: 'sub', id: 1 });
  await settled();
  heldLocks.get('tab-left')?.();
  await settled();
  assert.deepEqual(calls, [], 'the backend still starts');
  letStart();
  await settled();
  await settled();
  // What it asked for before it left is still done, as at any other time.
  assert.deepEqual(calls, [
    // The tab of the test before.
    ['connect', 1],
    ['disconnect', 1],
    ['connect', 2],
    ['receive', 2, 'sub'],
    ['receive', 2, 'req'],
    ['disconnect', 2],
    ['connect', 3],
    ['receive', 3, 'sub'],
  ]);
  // One that closes later is let go of at once.
  heldLocks.get('tab-stays')?.();
  await settled();
  assert.deepEqual(calls[calls.length - 1], ['disconnect', 3]);
});
