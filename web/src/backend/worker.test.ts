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

/** The locks the tabs hold, until each is let go of. */
const tabLocks = new Map<string, () => void>();
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    request: async (name: string, ...rest: unknown[]) => {
      const run = rest[rest.length - 1] as () => unknown;
      if (name.startsWith('tab-')) {
        await new Promise<void>((resolve) => {
          tabLocks.set(name, resolve);
        });
      }
      return run();
    },
  },
});
Object.assign(globalThis, {
  fakeHostWeb: { Worker: FakeBackend },
  BroadcastChannel: undefined,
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

test('a tab that closes while the backend starts leaves nothing open in it', async () => {
  await import('./worker');
  const left = tab('tab-left');
  left.says({ t: 'sub', id: 1 });
  left.says({ t: 'req', id: 2 });
  tab('tab-stays').says({ t: 'sub', id: 1 });
  await settled();
  tabLocks.get('tab-left')?.();
  await settled();
  assert.deepEqual(calls, [], 'the backend still starts');
  letStart();
  await settled();
  await settled();
  // What it asked for before it left is still done, as at any other time.
  assert.deepEqual(calls, [
    ['connect', 1],
    ['receive', 1, 'sub'],
    ['receive', 1, 'req'],
    ['disconnect', 1],
    ['connect', 2],
    ['receive', 2, 'sub'],
  ]);
  // One that closes later is let go of at once.
  tabLocks.get('tab-stays')?.();
  await settled();
  assert.deepEqual(calls[calls.length - 1], ['disconnect', 2]);
});
