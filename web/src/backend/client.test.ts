/* eslint-disable max-classes-per-file */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { AskHandler, BackendClient, BackendError, Transport } from './client';
import type { Down, UiaAsk, Up } from './protocol.gen';

class FakeTransport implements Transport {
  sent: Up[] = [];

  forgotten: number[] = [];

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

  forget(id: number) {
    this.forgotten.push(id);
  }

  reqs() {
    return this.sent.filter((up): up is Extract<Up, { t: 'req' }> => up.t === 'req');
  }
}

/** What a promise came to so far: `pending` until it settled. */
const outcome = async (promise: Promise<unknown>) => {
  let state: unknown = 'pending';
  promise.then(
    (value) => {
      state = { value };
    },
    (error) => {
      state = { error };
    }
  );
  // Settled promises call back in a microtask.
  await Promise.resolve();
  await Promise.resolve();
  return state;
};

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

test('a command the backend is silent about is given up, and only it', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  const silent = client.request('crypto.exportKeys', { passphrase: 'p' }, '@a:b');
  mock.timers.tick(30_000);
  const answered = client.request('raw.request', { method: 'GET', path: '/x' } as never, '@a:b');
  const [exportReq, rawReq] = transport.reqs();
  transport.onMessage({ t: 'res', id: rawReq.id, ok: true, result: { fine: true } });
  assert.deepEqual(await answered, { fine: true });
  assert.equal(await outcome(silent), 'pending');

  mock.timers.tick(30_000);
  const settled = (await outcome(silent)) as { error?: BackendError };
  assert.ok(settled.error instanceof BackendError, 'the export was not given up');
  assert.equal(settled.error.code, 'timeout');
  assert.deepEqual(transport.forgotten, [exportReq.id]);

  // An answer that comes after is dropped, and nothing else breaks.
  transport.onMessage({ t: 'res', id: exportReq.id, ok: true, result: { data: 'late' } });
  const after = client.request('raw.request', { method: 'GET', path: '/y' } as never, '@a:b');
  const afterReq = transport.reqs()[2];
  transport.onMessage({ t: 'res', id: afterReq.id, ok: true, result: 2 });
  assert.equal(await after, 2);
});

test('a command that says it is at work is waited for', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  const working = client.request('crypto.exportKeys', { passphrase: 'p' }, '@a:b');
  const [req] = transport.reqs();
  for (let i = 0; i < 10; i += 1) {
    mock.timers.tick(50_000);
    transport.onMessage({ t: 'working', id: req.id });
  }
  assert.equal(await outcome(working), 'pending');
  transport.onMessage({ t: 'res', id: req.id, ok: true, result: { data: 'keys' } });
  assert.deepEqual(await working, { data: 'keys' });
  assert.deepEqual(transport.forgotten, []);
});

test('a command waits for the user as long as they take', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  let answer: ((value: { stage: 'm.login.dummy' }) => void) | undefined;
  const onAsk: AskHandler = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const done = client.request('devices.delete', { deviceIds: ['D'] }, '@a:b', { onAsk });
  const [req] = transport.reqs();
  transport.onMessage({ t: 'ask', id: 4, req: req.id, kind: 'uia', data: question });
  mock.timers.tick(10 * 60_000);
  assert.equal(await outcome(done), 'pending');
  answer?.({ stage: 'm.login.dummy' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(transport.answers().length, 1);
  // From the answer on, the backend's silence counts again.
  mock.timers.tick(60_000);
  const settled = (await outcome(done)) as { error?: BackendError };
  assert.equal(settled.error?.code, 'timeout');
});

test('a command whose message cannot go out fails at once', async () => {
  const transport = new FakeTransport();
  transport.send = () => {
    throw new Error('cannot be cloned');
  };
  const client = new BackendClient(transport);
  await assert.rejects(
    client.request('crypto.exportKeys', { passphrase: 'p' }, '@a:b'),
    (error: BackendError) => error.code === 'internal' && /cannot be cloned/.test(error.message)
  );
});

/** A transport that can reach the backend again on a new connection. */
class ReattachingTransport extends FakeTransport {
  onReattached?: () => void;

  subs() {
    return this.sent.filter((up): up is Extract<Up, { t: 'sub' }> => up.t === 'sub');
  }

  answer(id: number, ok: boolean) {
    this.onMessage(
      ok
        ? ({ t: 'res', id, ok: true, result: { protocolVersion: 0, capabilities: [] } } as Down)
        : ({
            t: 'res',
            id,
            ok: false,
            error: { code: 'unsupported', message: 'protocol 47, this backend speaks 46' },
          } as Down)
    );
  }
}

const sink = () => {
  const heard: string[] = [];
  return {
    heard,
    sink: {
      snapshot: (data: unknown) => heard.push(`snap ${JSON.stringify(data)}`),
      diff: () => heard.push('diff'),
      gap: () => heard.push('gap'),
      end: (error: BackendError) => heard.push(`end ${error.code}`),
    },
  };
};

test('a stream opens again on a new connection once it speaks this protocol', async () => {
  const transport = new ReattachingTransport();
  const client = new BackendClient(transport);
  const rooms = sink();
  client.subscribe('rooms', {}, '@me:example.org', rooms.sink);
  transport.onMessage({ t: 'snap', sub: 1, seq: 0, data: [] } as Down);
  transport.onReattached?.();
  const [hello] = transport.reqs().slice(-1);
  assert.equal(hello?.method, 'app.hello');
  // Nothing opens before the new connection said it speaks this protocol.
  assert.equal(transport.subs().length, 1);
  transport.answer(hello.id, true);
  await tick();
  assert.equal(transport.subs().length, 2);
  assert.deepEqual(rooms.heard, ['snap []', 'gap']);
});

test('a connection of another protocol freezes the client and leaves what streams carried', async () => {
  const transport = new ReattachingTransport();
  const client = new BackendClient(transport);
  const rooms = sink();
  let frozen: BackendError | undefined;
  client.onFrozen((error) => {
    frozen = error;
  });
  client.subscribe('rooms', {}, '@me:example.org', rooms.sink);
  transport.onMessage({ t: 'snap', sub: 1, seq: 0, data: [] } as Down);
  transport.onReattached?.();
  transport.answer(transport.reqs().slice(-1)[0].id, false);
  await tick();
  assert.ok(frozen, 'the app hears of it');
  assert.equal(transport.subs().length, 1, 'no stream opens on a backend of another version');
  assert.deepEqual(rooms.heard, ['snap []', 'gap'], 'the stream does not end');
  const later = await outcome(client.request('app.state', {}));
  assert.equal((later as { error: BackendError }).error.code, 'cancelled');
  const late = sink();
  client.subscribe('spaces', {}, '@me:example.org', late.sink);
  await tick();
  assert.deepEqual(late.heard, ['end cancelled']);
});

test('a stream closed while its connection is checked never opens again', async () => {
  const transport = new ReattachingTransport();
  const client = new BackendClient(transport);
  const close = client.subscribe('rooms', {}, '@me:example.org', sink().sink);
  transport.onReattached?.();
  close();
  transport.answer(transport.reqs().slice(-1)[0].id, true);
  await tick();
  assert.equal(transport.subs().length, 1);
});

test('a stream whose message throws as it is taken in starts over, and ends if it keeps throwing', () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  const shown: unknown[] = [];
  let gaps = 0;
  let ended = undefined as BackendError | undefined;
  let throwing = 1;
  client.subscribe('typing', { roomId: '!room:example.org' } as never, 'acct', {
    snapshot(data) {
      if (throwing > 0) {
        throwing -= 1;
        throw new Error('could not show it');
      }
      shown.push(data);
    },
    diff() {},
    gap() {
      gaps += 1;
    },
    end(error) {
      ended = error;
    },
  });
  const sub = () => {
    const subs = transport.sent.filter((up) => up.t === 'sub');
    return (subs[subs.length - 1] as { id: number }).id;
  };
  const first = sub();
  // Throws, does not stall: the stream asks again for a fresh snapshot.
  transport.onMessage({ t: 'snap', sub: first, seq: 0, data: ['a'] } as unknown as Down);
  assert.equal(gaps, 1);
  assert.ok(transport.sent.some((up) => up.t === 'unsub' && up.id === first));
  const second = sub();
  assert.notEqual(second, first);
  transport.onMessage({ t: 'snap', sub: second, seq: 0, data: ['b'] } as unknown as Down);
  assert.deepEqual(shown, [['b']]);
  assert.equal(ended, undefined);
  // One that keeps throwing ends, saying why.
  throwing = 10;
  for (let n = 0; n < 3; n += 1) {
    transport.onMessage({
      t: 'snap',
      sub: sub(),
      seq: n === 0 ? 1 : 0,
      data: [],
    } as unknown as Down);
  }
  assert.equal((ended as BackendError | undefined)?.code, 'internal');
});
