import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BackendStartError,
  StartWait,
  isLoggedIn,
  onStartWait,
  sessionsLeftTeller,
  startBackend,
  whenDeletedGone,
} from './backend';
import { PROTOCOL_VERSION } from '../../backend/protocol.gen';
import type { AccountSummary, Up } from '../../backend/protocol.gen';

type FakePort = {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
};

const made: Array<{ name: string; closed: boolean; port: FakePort }> = [];

/**
 * Stands in for the backend's shared workers: the hub answers the start's
 * greeting, the app state and the account list.
 */
class FakeSharedWorker {
  /** Greetings held back, as a worker that waits for an older one does. */
  static failState = false;

  static held: Array<() => void> | undefined;

  readonly name: string;

  closed = false;

  onerror: (() => void) | null = null;

  readonly port: FakePort;

  constructor(_url: URL, options: { name: string }) {
    this.name = options.name;
    const answer = (data: unknown) => setTimeout(() => this.port.onmessage?.({ data }), 0);
    this.port = {
      onmessage: null,
      postMessage: (message) => {
        const up = message as Up;
        if (up.t === 'req' && up.method === 'app.hello') {
          const greet = () =>
            answer({
              t: 'res',
              id: up.id,
              ok: true,
              result: { protocolVersion: PROTOCOL_VERSION, host: 'web', capabilities: [] },
            });
          if (FakeSharedWorker.held) FakeSharedWorker.held.push(greet);
          else greet();
        } else if (up.t === 'req' && up.method === 'app.state') {
          if (FakeSharedWorker.failState) {
            answer({
              t: 'res',
              id: up.id,
              ok: false,
              error: { code: 'internal', message: 'state failed' },
            });
          } else answer({ t: 'res', id: up.id, ok: true, result: {} });
        } else if (up.t === 'sub') {
          answer({ t: 'snap', sub: up.id, seq: 0, data: [] });
        }
      },
      close: () => {
        this.closed = true;
      },
    };
    made.push(this);
  }
}
Object.assign(globalThis, { SharedWorker: FakeSharedWorker });

const hubs = () => made.filter((worker) => worker.name === 'dirac-hub');

test('after a backend that started breaks, a retry starts a new one', async () => {
  const first = await startBackend();
  assert.equal(await startBackend(), first, 'one backend for every caller');
  const heard: BackendStartError[] = [];
  first.onLost((error) => heard.push(error));

  // The hub breaks: the app hears it, and lets go of that backend.
  const [hub] = hubs();
  hub.port.onmessage?.({ data: { t: 'fatal', error: 'it broke' } });
  assert.equal(heard.length, 1);
  assert.equal(heard[0].reason, 'failed');
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
  assert.ok(hub.closed, 'the lost backend is let go of');

  // Whoever listens only after the loss hears of it as well.
  const late = await new Promise<BackendStartError>((resolve) => {
    first.onLost(resolve);
  });
  assert.equal(late.reason, 'failed');

  // Retry: a new transport, to a new hub, which answers.
  const second = await startBackend();
  assert.notEqual(second, first);
  assert.equal(hubs().length, 2);
  assert.deepEqual(second.capabilities, []);
});

test('a start that waits for an older version in another tab goes on once it lets go', async () => {
  // The backend of the test before is let go of.
  const before = hubs();
  before[before.length - 1].port.onmessage?.({ data: { t: 'fatal', error: 'done' } });
  const waits: Array<StartWait | undefined> = [];
  const stop = onStartWait((wait) => waits.push(wait));
  FakeSharedWorker.held = [];
  const starting = startBackend();
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
  const after = hubs();
  const hub = after[after.length - 1];
  // The older version waits for a call in its tab to end.
  hub.port.onmessage?.({ data: { t: 'blocked', call: true } });
  assert.deepEqual(waits, [undefined, 'callElsewhere']);
  const outcome = await Promise.race([
    starting.then(() => 'started'),
    new Promise((resolve) => {
      setTimeout(() => resolve('waiting'), 20);
    }),
  ]);
  assert.equal(outcome, 'waiting', 'the start is not given up');
  // It lets go: what this tab asked is answered, and the start ends.
  const { held } = FakeSharedWorker;
  FakeSharedWorker.held = undefined;
  held.forEach((greet) => greet());
  const backend = await starting;
  assert.deepEqual(backend.capabilities, []);
  assert.deepEqual(waits, [undefined, 'callElsewhere', undefined]);
  stop();
});

test('a start waits for a call in another tab for as long as the call goes on', async (ctx) => {
  const before = hubs();
  before[before.length - 1].port.onmessage?.({ data: { t: 'fatal', error: 'done' } });
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  FakeSharedWorker.held = [];
  const starting = startBackend();
  let outcome = 'waiting';
  starting.then(
    () => {
      outcome = 'started';
    },
    (error) => {
      outcome = `given up: ${error.message}`;
    }
  );
  await settled();
  const after = hubs();
  after[after.length - 1].port.onmessage?.({ data: { t: 'blocked', call: true } });
  for (let minute = 0; minute < 10; minute += 1) {
    ctx.mock.timers.tick(61_000);
    // eslint-disable-next-line no-await-in-loop
    await settled();
  }
  assert.equal(outcome, 'waiting');
  const { held } = FakeSharedWorker;
  FakeSharedWorker.held = undefined;
  held.forEach((greet) => greet());
  for (let step = 0; step < 50 && outcome === 'waiting'; step += 1) {
    ctx.mock.timers.tick(10);
    // eslint-disable-next-line no-await-in-loop
    await settled();
  }
  assert.equal(outcome, 'started');
});

test('a start whose other tab has let go waits only for its own backend', async (ctx) => {
  const before = hubs();
  before[before.length - 1].port.onmessage?.({ data: { t: 'fatal', error: 'done' } });
  ctx.mock.timers.enable({ apis: ['setTimeout'] });
  const later = async (ms: number) => {
    ctx.mock.timers.tick(ms);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  };
  const waits: Array<StartWait | undefined> = [];
  const stop = onStartWait((wait) => waits.push(wait));
  FakeSharedWorker.held = [];
  let outcome = 'waiting';
  startBackend().then(
    () => {
      outcome = 'started';
    },
    () => {
      outcome = 'given up';
    }
  );
  await later(0);
  const after = hubs();
  const { port } = after[after.length - 1];
  port.onmessage?.({ data: { t: 'blocked' } });
  await later(59_000);
  port.onmessage?.({ data: { t: 'unblocked' } });
  assert.deepEqual(waits, [undefined, 'olderVersion', undefined]);
  // The backend has its whole time from here on, and no more than that.
  await later(59_000);
  assert.equal(outcome, 'waiting');
  await later(61_000);
  assert.equal(outcome, 'given up');
  FakeSharedWorker.held = undefined;
  stop();
});

test('a login that never signed anyone in has no session, also while it is removed', () => {
  const summary = (fields: Partial<AccountSummary>) =>
    ({ account: 'pending:s', slot: 's', phase: 'pending', ...fields } as AccountSummary);
  assert.equal(isLoggedIn(summary({})), false);
  // Forgotten at a start: listed as a removal until it is gone.
  assert.equal(
    isLoggedIn(
      summary({ phase: 'failed', cleaning: { removing: true, running: true, deleted: false } })
    ),
    false
  );
  // An account with a user keeps showing while it is signed out or removed.
  const user = { account: '@a:example.org', userId: '@a:example.org' };
  assert.equal(isLoggedIn(summary({ ...user, phase: 'ready' })), true);
  assert.equal(
    isLoggedIn(
      summary({
        ...user,
        phase: 'failed',
        cleaning: { removing: true, running: false, deleted: false },
      })
    ),
    true
  );
});

test('an account deleted on its homeserver is told of once it is gone from this device', () => {
  const summary = (fields: Partial<AccountSummary>) =>
    ({ account: '@stays:example.org', slot: 's', phase: 'ready', ...fields } as AccountSummary);
  let listed: AccountSummary[] = [
    summary({ userId: '@stays:example.org' }),
    summary({
      account: 'pending:slot',
      slot: 'gone',
      cleaning: { removing: true, running: true, deleted: true },
    }),
  ];
  const listeners = new Set<() => void>();
  const store = {
    all: () => listed,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let told = 0;
  whenDeletedGone(store, '@gone:example.org', () => {
    told += 1;
  });
  assert.equal(told, 0, 'told while it is still being removed');
  listed = [listed[0]];
  listeners.forEach((listener) => listener());
  listeners.forEach((listener) => listener());
  assert.equal(told, 1);
  assert.equal(listeners.size, 0);
  // Already gone: told at once.
  whenDeletedGone(store, '@gone:example.org', () => {
    told += 1;
  });
  assert.equal(told, 2);
});

test('the backend forgets a removal it noted only once it was shown, each once', async () => {
  let listed = [
    { account: '@gone:example.org', userId: '@gone:example.org', slot: 'g', phase: 'ready' },
  ] as AccountSummary[];
  const listeners = new Set<() => void>();
  const store = {
    all: () => listed,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const events: string[] = [];
  const tell = sessionsLeftTeller(
    store,
    async (told) => {
      events.push(`dismissed ${told.map((left) => left.userId).join()}`);
    },
    (left) => {
      events.push(`shown ${left.userId}`);
    }
  );
  const deleted = { userId: '@gone:example.org', neverReached: false, deleted: true };
  const ended = { userId: '@ended:example.org', neverReached: true, deleted: false };
  tell([deleted, ended]);
  tell([deleted, ended]);
  // The deletion waits until its account is gone, and is forgotten only
  // after that: a page closed meanwhile leaves it to the next start.
  assert.deepEqual(events, ['shown @ended:example.org', 'dismissed @ended:example.org']);
  listed = [];
  listeners.forEach((listener) => listener());
  assert.deepEqual(events.slice(2), ['shown @gone:example.org', 'dismissed @gone:example.org']);
});

test('a rejected start closes the previous transport before retry', async () => {
  hubs()[hubs().length - 1]?.port.onmessage?.({ data: { t: 'fatal', error: 'done' } });
  FakeSharedWorker.failState = true;
  await assert.rejects(startBackend(), /state failed/);
  FakeSharedWorker.failState = false;
  assert.ok(hubs()[hubs().length - 1]?.closed);
});

test('startup surfaces a silent accounts stream even when the state command answered', async (t) => {
  const { BackendClient } = await import('../../backend/client');
  const { Replica } = await import('../../backend/replica');
  const { waitForStore } = await import('./backend');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const replica = new Replica(
    new BackendClient({
      onMessage() {},
      send() {},
      async stage() {
        return { id: 'file' };
      },
    })
  );
  const accounts = replica.store('accounts', {}, undefined, undefined);
  replica.retain(accounts);
  const started = waitForStore(replica, accounts);
  t.mock.timers.tick(15000);
  t.mock.timers.tick(30000);
  await assert.rejects(started, /account list/);
  replica.close();
});
