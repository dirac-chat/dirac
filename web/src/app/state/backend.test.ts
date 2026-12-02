import test from 'node:test';
import assert from 'node:assert/strict';
import { BackendStartError, startBackend } from './backend';
import { PROTOCOL_VERSION } from '../../backend/protocol.gen';
import type { Up } from '../../backend/protocol.gen';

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
          answer({
            t: 'res',
            id: up.id,
            ok: true,
            result: { protocolVersion: PROTOCOL_VERSION, host: 'web', capabilities: [] },
          });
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
