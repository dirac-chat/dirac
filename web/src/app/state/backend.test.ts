import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendStartError, StartWait, isLoggedIn, onStartWait, startBackend } from './backend';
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
  static held: Array<() => void> | undefined;

  readonly name: string;

  closed = false;

  onerror: (() => void) | null = null;

  readonly port: FakePort;

  constructor(_url: URL, options: { name: string }) {
    this.name = options.name;
    const answer = (data: unknown) => setTimeout(() => this.port.onmessage?.({ data }));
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
          answer({ t: 'res', id: up.id, ok: true, result: {} });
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

test('a login that never signed anyone in has no session, also while it is removed', () => {
  const summary = (fields: Partial<AccountSummary>) =>
    ({ account: 'pending:s', slot: 's', phase: 'pending', ...fields } as AccountSummary);
  assert.equal(isLoggedIn(summary({})), false);
  // Forgotten at a start: listed as a removal until it is gone.
  assert.equal(
    isLoggedIn(summary({ phase: 'failed', cleaning: { removing: true, running: true } })),
    false
  );
  // An account with a user keeps showing while it is signed out or removed.
  const user = { account: '@a:example.org', userId: '@a:example.org' };
  assert.equal(isLoggedIn(summary({ ...user, phase: 'ready' })), true);
  assert.equal(
    isLoggedIn(summary({ ...user, phase: 'failed', cleaning: { removing: true, running: false } })),
    true
  );
});
