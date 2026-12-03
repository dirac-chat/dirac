import test from 'node:test';
import assert from 'node:assert/strict';
import { AskHandler, BackendClient, Transport } from './client';
import type { Down, UiaAsk, Up } from './protocol.gen';

class FakeTransport implements Transport {
  sent: Up[] = [];

  onMessage: (down: Down) => void;

  constructor() {
    this.onMessage = () => undefined;
  }

  send(up: Up) {
    this.sent.push(up);
  }

  // eslint-disable-next-line class-methods-use-this
  async stage() {
    return { id: 'file' };
  }

  answers() {
    return this.sent.filter((up) => up.t === 'answer');
  }
}

const question: UiaAsk = { flows: [['m.login.password']], completed: [], params: {}, fallback: {} };
const tick = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

test('a question goes to the handler of its command, and the answer back', async () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  const asked: unknown[] = [];
  const onAsk: AskHandler = async (ask) => {
    asked.push(ask);
    return { stage: 'm.login.password', password: 'hunter2' };
  };
  const done = client.request('devices.delete', { deviceIds: ['D'] }, '@a:b', { onAsk });
  const req = transport.sent[0] as Extract<Up, { t: 'req' }>;
  transport.onMessage({ t: 'ask', id: 7, req: req.id, kind: 'uia', data: question });
  await tick();
  assert.deepEqual(asked, [{ kind: 'uia', data: question }]);
  assert.deepEqual(transport.answers(), [
    { t: 'answer', id: 7, result: { stage: 'm.login.password', password: 'hunter2' } },
  ]);
  transport.onMessage({ t: 'res', id: req.id, ok: true, result: {} });
  await done;
});

test('a command without a handler gives up on what it is asked', async () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  client.request('devices.delete', { deviceIds: ['D'] }, '@a:b');
  const req = transport.sent[0] as Extract<Up, { t: 'req' }>;
  transport.onMessage({ t: 'ask', id: 3, req: req.id, kind: 'uia', data: question });
  assert.deepEqual(transport.answers(), [{ t: 'answer', id: 3, result: null }]);
});

test('a question the backend takes back is not answered', async () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  let release: (() => void) | undefined;
  let aborted = false;
  const onAsk: AskHandler = (_, signal) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      release = () => resolve({ stage: 'm.login.dummy' });
    });
  client.request('devices.delete', { deviceIds: ['D'] }, '@a:b', { onAsk });
  const req = transport.sent[0] as Extract<Up, { t: 'req' }>;
  transport.onMessage({ t: 'ask', id: 5, req: req.id, kind: 'uia', data: question });
  transport.onMessage({ t: 'unask', id: 5 });
  assert.ok(aborted);
  release?.();
  await tick();
  assert.deepEqual(transport.answers(), []);
});

test('the end of a command withdraws its questions', async () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  let aborted = false;
  const onAsk: AskHandler = (_, signal) =>
    new Promise(() => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
    });
  const done = client.request('devices.delete', { deviceIds: ['D'] }, '@a:b', { onAsk });
  const req = transport.sent[0] as Extract<Up, { t: 'req' }>;
  transport.onMessage({ t: 'ask', id: 9, req: req.id, kind: 'uia', data: question });
  transport.onMessage({
    t: 'res',
    id: req.id,
    ok: false,
    error: { code: 'cancelled', message: 'gone' },
  });
  await assert.rejects(done);
  assert.ok(aborted);
});

test('a call stream that misses a message ends instead of starting over', () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  const ended: string[] = [];
  const updates: unknown[] = [];
  const sink = {
    snapshot: (data: unknown) => updates.push(data),
    diff: (ops: unknown[]) => updates.push(ops),
    end: (error: Error) => ended.push(error.message),
  };
  client.subscribe('call', { roomId: '!room:example.org' } as never, 'acct', sink as never);
  client.subscribe('rooms', {} as never, 'acct', sink as never);
  const subs = transport.sent.filter((up) => up.t === 'sub');
  const [call, rooms] = subs.map((up) => (up as { id: number }).id);
  transport.onMessage({ t: 'snap', sub: call, seq: 0, data: {} } as Down);
  transport.onMessage({ t: 'diff', sub: call, seq: 2, ops: [] } as Down);
  transport.onMessage({ t: 'diff', sub: rooms, seq: 3, ops: [] } as Down);
  assert.deepEqual(ended, ['the call lost a message']);
  const reopened = transport.sent.filter((up) => up.t === 'sub').slice(2);
  assert.deepEqual(
    reopened.map((up) => (up as { stream: string }).stream),
    ['rooms']
  );
});
