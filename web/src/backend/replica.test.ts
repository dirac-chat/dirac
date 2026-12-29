import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BackendClient, BackendError, Transport } from './client';
import type { Down, RoomSummary, TimelineItem, Up } from './protocol.gen';
import { Replica, applyListOp, stableKey, withNextFrame } from './replica';
import { diagnosticsReport, resetDiagnostics } from '../app/utils/diagnostics';

/** A transport that records what the UI sends and lets a test answer. */
class FakeTransport implements Transport {
  sent: Up[] = [];

  onMessage: (down: Down) => void;

  onReattached?: () => void;

  constructor() {
    this.onMessage = () => undefined;
  }

  send(up: Up) {
    this.sent.push(up);
  }

  staged = 0;

  async stage() {
    this.staged += 1;
    return { id: `file-${this.staged}` };
  }

  last<T extends Up['t']>(t: T): Extract<Up, { t: T }> {
    const found = [...this.sent].reverse().find((up) => up.t === t);
    assert.ok(found, `nothing of type ${t} was sent`);
    return found as Extract<Up, { t: T }>;
  }
}

const setup = () => {
  const transport = new FakeTransport();
  const client = new BackendClient(transport);
  // Changes are applied only when a test says so, as a frame would.
  const replica = new Replica(client, { schedule: () => undefined, linger: 0 });
  return { transport, client, replica };
};

const room = (roomId: string, name: string) => ({ roomId, name } as unknown as RoomSummary);
const item = (id: string) => ({ kind: 'virtual', id } as unknown as TimelineItem);

test('a command resolves with its result and rejects with the backend error', async () => {
  const { transport, client } = setup();
  const joined = client.request('room.join', { idOrAlias: '#lobby:example.org', via: [] }, '@a:b');
  const request = transport.last('req');
  assert.deepEqual(
    { method: request.method, account: request.account, params: request.params },
    { method: 'room.join', account: '@a:b', params: { idOrAlias: '#lobby:example.org', via: [] } }
  );
  transport.onMessage({ t: 'res', id: request.id, ok: true, result: { roomId: '!r:b' } });
  assert.deepEqual(await joined, { roomId: '!r:b' });

  const refused = client.request('room.leave', { roomId: '!r:b' }, '@a:b');
  transport.onMessage({
    t: 'res',
    id: transport.last('req').id,
    ok: false,
    error: {
      code: 'matrix',
      message: 'You are not in the room',
      matrix: { errcode: 'M_FORBIDDEN', status: 403 },
    },
  });
  await assert.rejects(
    refused,
    (error: BackendError) => error.errcode === 'M_FORBIDDEN' && error.code === 'matrix'
  );
});

test('a keyed stream applies its snapshot and diffs, and tells only the keys that changed', () => {
  const { transport, replica } = setup();
  const store = replica.store('rooms', {}, '@a:b', undefined);
  replica.retain(store);
  const { id } = transport.last('sub');
  assert.equal(store.status, 'loading');

  let allChanges = 0;
  let firstChanges = 0;
  let secondChanges = 0;
  store.subscribe(() => {
    allChanges += 1;
  });
  store.subscribeKey('!1:b', () => {
    firstChanges += 1;
  });
  store.subscribeKey('!2:b', () => {
    secondChanges += 1;
  });

  transport.onMessage({
    t: 'snap',
    sub: id,
    seq: 0,
    data: [room('!1:b', 'One'), room('!2:b', 'Two')],
  });
  assert.equal(store.size, 0, 'nothing is applied before the frame');
  replica.flush();
  assert.equal(store.status, 'ready');
  assert.deepEqual(
    store.all().map((r) => r.name),
    ['One', 'Two']
  );
  assert.deepEqual([allChanges, firstChanges, secondChanges], [1, 1, 1]);

  const before = store.all();
  transport.onMessage({
    t: 'diff',
    sub: id,
    seq: 1,
    ops: [{ op: 'upsert', value: room('!2:b', 'Two, renamed') }],
  });
  transport.onMessage({
    t: 'diff',
    sub: id,
    seq: 2,
    ops: [{ op: 'upsert', value: room('!3:b', 'Three') }],
  });
  replica.flush();
  assert.equal(store.get('!2:b')?.name, 'Two, renamed');
  assert.equal(store.size, 3);
  assert.notEqual(store.all(), before, 'the array is new after a change');
  assert.equal(store.all(), store.all(), 'and stays the same until the next one');
  // Two messages in one frame are one notification.
  assert.deepEqual([allChanges, firstChanges, secondChanges], [2, 1, 2]);

  transport.onMessage({ t: 'diff', sub: id, seq: 3, ops: [{ op: 'remove', key: '!1:b' }] });
  replica.flush();
  assert.equal(store.has('!1:b'), false);
  assert.deepEqual([allChanges, firstChanges, secondChanges], [3, 2, 2]);
});

test('a list stream follows every list operation', () => {
  const list = ['a', 'b', 'c'];
  applyListOp(list, { op: 'pushFront', value: 'z' });
  applyListOp(list, { op: 'pushBack', value: 'd' });
  assert.deepEqual(list, ['z', 'a', 'b', 'c', 'd']);
  applyListOp(list, { op: 'insert', index: 1, value: 'y' });
  applyListOp(list, { op: 'set', index: 0, value: 'Z' });
  applyListOp(list, { op: 'remove', index: 2 });
  assert.deepEqual(list, ['Z', 'y', 'b', 'c', 'd']);
  applyListOp(list, { op: 'popFront' });
  applyListOp(list, { op: 'popBack' });
  applyListOp(list, { op: 'truncate', length: 2 });
  assert.deepEqual(list, ['y', 'b']);
  applyListOp(list, { op: 'append', values: ['e', 'f'] });
  assert.deepEqual(list, ['y', 'b', 'e', 'f']);
  applyListOp(list, { op: 'reset', values: ['r'] });
  assert.deepEqual(list, ['r']);
  applyListOp(list, { op: 'clear' });
  assert.deepEqual(list, []);

  const { transport, replica } = setup();
  const store = replica.store(
    'timeline',
    { roomId: '!1:b', focus: { t: 'live' }, showHidden: false },
    '@a:b',
    undefined
  );
  replica.retain(store);
  const { id } = transport.last('sub');
  transport.onMessage({ t: 'snap', sub: id, seq: 0, data: [item('1'), item('2')] });
  transport.onMessage({
    t: 'diff',
    sub: id,
    seq: 1,
    ops: [
      { op: 'pushBack', value: item('3') },
      { op: 'remove', index: 0 },
    ],
  });
  replica.flush();
  assert.deepEqual(
    store.items().map((i) => (i as { id: string }).id),
    ['2', '3']
  );
});

test('a missing message makes the stream start over', () => {
  const { transport, replica } = setup();
  const store = replica.store('rooms', {}, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;
  transport.onMessage({ t: 'snap', sub: first, seq: 0, data: [room('!1:b', 'One')] });
  // seq 1 never arrives.
  transport.onMessage({
    t: 'diff',
    sub: first,
    seq: 2,
    ops: [{ op: 'upsert', value: room('!2:b', 'Two') }],
  });
  assert.equal(transport.last('unsub').id, first);
  const second = transport.last('sub').id;
  assert.notEqual(second, first);

  transport.onMessage({
    t: 'snap',
    sub: second,
    seq: 0,
    data: [room('!1:b', 'One'), room('!2:b', 'Two')],
  });
  replica.flush();
  assert.equal(store.size, 2);

  // Releasing closes the stream under the ID it has now.
  replica.release(store);
  assert.equal(transport.last('unsub').id, second);
});

test('stores are shared by equal parameters and closed with their last user', () => {
  const { transport, replica } = setup();
  const a = replica.store('room', { roomId: '!1:b' }, '@a:b', undefined);
  const b = replica.store('room', { roomId: '!1:b' }, '@a:b', undefined);
  const other = replica.store('room', { roomId: '!1:b' }, '@c:d', undefined);
  assert.equal(a, b);
  assert.notEqual(a, other);

  replica.retain(a);
  replica.retain(b);
  assert.equal(transport.sent.filter((up) => up.t === 'sub').length, 1);
  replica.release(a);
  assert.equal(transport.sent.filter((up) => up.t === 'unsub').length, 0);
  replica.release(b);
  assert.equal(transport.sent.filter((up) => up.t === 'unsub').length, 1);
  assert.notEqual(
    replica.store('room', { roomId: '!1:b' }, '@a:b', undefined),
    a,
    'a closed store is not reused'
  );
});

test('a store released with a shorter wait closes after it, unless used again', async () => {
  const transport = new FakeTransport();
  const replica = new Replica(new BackendClient(transport), {
    schedule: () => undefined,
    linger: 60_000,
  });
  const unsubs = () => transport.sent.filter((up) => up.t === 'unsub').length;
  const store = replica.store('presence', { users: ['@a:b'] }, '@a:b', undefined);
  replica.retain(store);
  replica.release(store, 5);
  replica.retain(store);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  assert.equal(unsubs(), 0, 'used again within the wait');
  replica.release(store, 5);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  assert.equal(unsubs(), 1);
});

test('an ended stream reports its error', () => {
  const { transport, replica } = setup();
  const store = replica.store('session', {}, '@a:b', undefined);
  replica.retain(store);
  transport.onMessage({
    t: 'end',
    sub: transport.last('sub').id,
    error: { code: 'cancelled', message: 'logged out' },
  });
  replica.flush();
  assert.equal(store.status, 'ended');
  assert.equal(store.error?.code, 'cancelled');
  replica.release(store);
});

test('a sign-in under an account key that ended starts from fresh stores', () => {
  const { transport, replica } = setup();
  const old = replica.store('session', {}, '@a:b', undefined);
  const other = replica.store('session', {}, '@c:d', undefined);
  replica.retain(old);
  replica.retain(other);
  // The account was signed out: its stream ended, and a view still holds it.
  transport.onMessage({
    t: 'end',
    sub: transport.sent.filter((up) => up.t === 'sub')[0].id,
    error: { code: 'cancelled', message: 'logged out' },
  });
  replica.flush();
  replica.forgetSignIn('@a:b', undefined);

  // Signed in again as the same user: a new stream, not the ended one.
  const fresh = replica.store('session', {}, '@a:b', undefined);
  assert.notEqual(fresh, old);
  replica.retain(fresh);
  assert.equal(fresh.status, 'loading');
  assert.equal(transport.sent.filter((up) => up.t === 'sub').length, 3);
  // The old view letting go leaves the new store in place.
  replica.release(old);
  assert.equal(replica.store('session', {}, '@a:b', undefined), fresh);
  assert.equal(
    replica.store('session', {}, '@c:d', undefined),
    other,
    'other accounts keep theirs'
  );
});

test("a sign-in's streams are its own, and go with it alone", () => {
  const { transport, replica } = setup();
  const first = replica.store('session', {}, '@a:b', 'first');
  replica.retain(first);
  const subs = transport.sent.filter((up) => up.t === 'sub');
  const sub = subs[subs.length - 1];
  assert.equal(sub?.t === 'sub' && sub.signIn, 'first', 'the stream names its sign-in');
  // The same user signed in again: the next sign-in has stores of its own.
  const second = replica.store('session', {}, '@a:b', 'second');
  assert.notEqual(second, first);
  replica.retain(second);
  replica.forgetSignIn('@a:b', 'first');
  assert.equal(replica.store('session', {}, '@a:b', 'second'), second, 'the later one stays');
  assert.notEqual(replica.store('session', {}, '@a:b', 'first'), first);
});

test('streams the backend ended for good open again when their account runs again', () => {
  const { transport, replica } = setup();
  const subs = () => transport.sent.filter((up) => up.t === 'sub').length;
  const session = replica.store('session', {}, '@a:b', undefined);
  const other = replica.store('session', {}, '@c:d', undefined);
  replica.retain(session);
  replica.retain(other);
  // The account stops (its cache is cleared): its streams end, for good.
  transport.onMessage({
    t: 'end',
    sub: (transport.sent.filter((up) => up.t === 'sub')[0] as Extract<Up, { t: 'sub' }>).id,
    error: { code: 'cancelled', message: 'the account stopped' },
  });
  replica.flush();
  assert.equal(session.status, 'ended');
  assert.equal(subs(), 2, 'a stream ended for good was asked for again on its own');

  replica.reopen('@a:b');
  assert.equal(subs(), 3);
  const again = transport.last('sub');
  assert.equal(again.account, '@a:b');
  transport.onMessage({
    t: 'snap',
    sub: again.id,
    seq: 0,
    data: { deviceId: 'D' },
  } as unknown as Down);
  replica.flush();
  assert.equal(session.status, 'ready');
  // What is open is left as it is.
  replica.reopen('@a:b');
  replica.reopen('@c:d');
  assert.equal(subs(), 3);
  replica.release(session);
  replica.release(other);
});

test('parameter keys ignore property order and undefined values', () => {
  assert.equal(
    stableKey({ b: 1, a: [1, { d: 2, c: 3 }] }),
    stableKey({ a: [1, { c: 3, d: 2 }], b: 1 })
  );
  assert.equal(stableKey({ a: 1, b: undefined }), stableKey({ a: 1 }));
  assert.notEqual(stableKey({ a: 1 }), stableKey({ a: '1' }));
});

test('a partial snapshot adds and updates, and only a complete one removes', () => {
  const { transport, replica } = setup();
  const store = replica.store('threads', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const { id } = transport.last('sub');
  const thread = (rootId: string, ts: number) =>
    ({ rootId, ts } as unknown as { rootId: string; ts: number });
  transport.onMessage({ t: 'snap', sub: id, seq: 0, data: [thread('$1', 1), thread('$2', 2)] });
  replica.flush();
  let secondChanges = 0;
  store.subscribeKey('$2', () => {
    secondChanges += 1;
  });

  // The backend knows only part of the list again (a resubscribe, before
  // the homeserver answered): nothing that was shown goes.
  transport.onMessage({
    t: 'snap',
    sub: id,
    seq: 1,
    partial: true,
    data: [thread('$1', 10), thread('$3', 3)],
  });
  replica.flush();
  assert.deepEqual(
    store
      .all()
      .map((t) => [t.rootId, t.ts])
      .sort(),
    [
      ['$1', 10],
      ['$2', 2],
      ['$3', 3],
    ]
  );
  assert.equal(secondChanges, 0, 'a row the partial snapshot left out is not even touched');

  // The complete one is what the store holds from then on.
  transport.onMessage({ t: 'snap', sub: id, seq: 2, data: [thread('$1', 10), thread('$3', 3)] });
  replica.flush();
  assert.deepEqual(
    store
      .all()
      .map((t) => t.rootId)
      .sort(),
    ['$1', '$3']
  );
  assert.equal(secondChanges, 1);
});

test('a partial value snapshot is taken only while nothing is held', () => {
  const { transport, replica } = setup();
  const store = replica.store('typing', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const { id } = transport.last('sub');
  transport.onMessage({ t: 'snap', sub: id, seq: 0, partial: true, data: [] });
  replica.flush();
  assert.deepEqual(store.get(), []);
  assert.equal(store.status, 'ready');
  transport.onMessage({ t: 'snap', sub: id, seq: 1, data: ['@c:b'] });
  replica.flush();
  transport.onMessage({ t: 'snap', sub: id, seq: 2, partial: true, data: [] });
  replica.flush();
  assert.deepEqual(store.get(), ['@c:b']);
  transport.onMessage({ t: 'snap', sub: id, seq: 3, data: [] });
  replica.flush();
  assert.deepEqual(store.get(), []);
});

test('a stream opened again on a new connection shows what it held until its snapshot', async () => {
  const { transport, replica } = setup();
  const store = replica.store('rooms', {}, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;
  transport.onMessage({
    t: 'snap',
    sub: first,
    seq: 0,
    data: [room('!1:b', 'One'), room('!2:b', 'Two')],
  });
  replica.flush();
  const seen: string[][] = [];
  store.subscribe(() => seen.push(store.all().map((r) => r.name)));

  // The server's socket came back: every stream is opened anew.
  transport.onReattached?.();
  assert.ok(transport.onReattached, 'the client listens for a new connection');
  replica.flush();
  assert.equal(store.size, 2, 'nothing is dropped while the protocol is checked');
  // The streams open again once the backend speaks this protocol.
  const hello = transport.last('req');
  assert.equal(hello.method, 'app.hello');
  transport.onMessage({ t: 'res', id: hello.id, ok: true, result: {} });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const second = transport.last('sub').id;
  assert.notEqual(second, first);
  replica.flush();
  assert.equal(store.status, 'ready');
  assert.equal(store.size, 2, 'nothing is dropped while the new snapshot is on its way');

  // A message of the old subscription that arrives late changes nothing.
  transport.onMessage({ t: 'snap', sub: first, seq: 1, data: [] });
  replica.flush();
  assert.equal(store.size, 2);

  transport.onMessage({
    t: 'snap',
    sub: second,
    seq: 0,
    data: [room('!1:b', 'One'), room('!2:b', 'Two, renamed')],
  });
  replica.flush();
  assert.deepEqual(seen, [['One', 'Two, renamed']], 'one step, never an empty frame');

  // The same after a lost message.
  transport.onMessage({ t: 'diff', sub: second, seq: 5, ops: [] });
  const third = transport.last('sub').id;
  assert.notEqual(third, second);
  replica.flush();
  assert.equal(store.size, 2);

  // And after the backend ended the stream and it is retried.
  transport.onMessage({
    t: 'end',
    sub: third,
    error: { code: 'internal', message: 'the worker stopped' },
  });
  replica.flush();
  assert.equal(store.status, 'ended');
  assert.equal(store.size, 2, 'an ended stream keeps what it showed');
});

test('trust shown stays through a move to a new backend that reads it again', async () => {
  const { transport, replica } = setup();
  const session = replica.store('session', {}, '@a:b', undefined);
  const devices = replica.store('devices', {}, '@a:b', undefined);
  replica.retain(session);
  replica.retain(devices);
  const subs = transport.sent.filter((up) => up.t === 'sub').map((up) => up.id);
  const base = { verificationError: false, verificationChecking: false } as const;
  const phone = {
    deviceId: 'PHONE',
    current: false,
    hasKeys: true,
    verified: true,
    ed25519Key: 'key-1',
    verificationError: false,
  };
  const here = { deviceId: 'HERE', current: true, verified: true, verificationError: false };
  transport.onMessage({ t: 'snap', sub: subs[0], seq: 0, data: { ...base, verified: true } });
  transport.onMessage({
    t: 'snap',
    sub: subs[1],
    seq: 0,
    data: { status: 'ready', devices: [here, phone] },
  });
  replica.flush();
  const statuses: string[] = [];
  session.subscribe(() => statuses.push(session.status));

  // A newer build's worker takes over: it knows nothing of trust yet.
  transport.onReattached?.();
  replica.flush();
  assert.equal(session.status, 'refreshing', 'what is held stays, it is not loading');
  assert.equal(devices.status, 'refreshing');
  const hello = transport.last('req');
  transport.onMessage({ t: 'res', id: hello.id, ok: true, result: {} });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  const [s2, d2] = transport.sent
    .filter((up) => up.t === 'sub')
    .slice(-2)
    .map((up) => up.id);
  transport.onMessage({
    t: 'snap',
    sub: s2,
    seq: 0,
    data: { ...base, verified: undefined, verificationChecking: true },
  });
  transport.onMessage({
    t: 'snap',
    sub: d2,
    seq: 0,
    data: {
      status: 'checking',
      devices: [{ deviceId: 'HERE', current: true, verificationError: false }],
    },
  });
  replica.flush();
  assert.ok(!statuses.includes('loading'), `never loading: ${statuses.join(' ')}`);
  const shown = session.get() as { verified?: boolean; verificationChecking: boolean };
  assert.equal(shown.verified, true, 'the last answer stays shown');
  assert.equal(shown.verificationChecking, true, 'and is marked as read again');
  const list = devices.get() as { status: string; devices: (typeof phone)[] };
  assert.equal(list.status, 'checking');
  assert.deepEqual(
    list.devices.map((device) => [device.deviceId, device.verified]),
    [
      ['HERE', true],
      ['PHONE', true],
    ]
  );

  // A worse answer replaces it at once; a read list replaces the rows.
  transport.onMessage({ t: 'snap', sub: s2, seq: 1, data: { ...base, verified: false } });
  transport.onMessage({
    t: 'snap',
    sub: d2,
    seq: 1,
    data: { status: 'ready', devices: [{ ...here, verified: false }] },
  });
  replica.flush();
  assert.equal((session.get() as { verified?: boolean }).verified, false);
  assert.deepEqual(
    (devices.get() as typeof list).devices.map((device) => [device.deviceId, device.verified]),
    [['HERE', false]]
  );
});

test('changes are applied also when the page is hidden before the frame they wait for', async () => {
  const page = globalThis as unknown as Record<string, unknown>;
  const before = ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const frames = new Map<number, () => void>();
  const draw = () => {
    const due = Array.from(frames.values());
    frames.clear();
    due.forEach((frame) => frame());
  };
  page.document = { visibilityState: 'visible' };
  page.requestAnimationFrame = (frame: () => void) => {
    frames.set(frames.size + 1, frame);
    return frames.size;
  };
  page.cancelAnimationFrame = (id: number) => frames.delete(id);
  const wait = (ms: number) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  try {
    const transport = new FakeTransport();
    const replica = new Replica(new BackendClient(transport), { linger: 0 });
    const store = replica.store('room', { roomId: '!1:b' }, '@a:b', undefined);
    replica.retain(store);
    const { id } = transport.last('sub');
    const name = () => (store.get() as unknown as RoomSummary | undefined)?.name;

    // Visible: with the frame, once.
    transport.onMessage({ t: 'snap', sub: id, seq: 0, data: room('!1:b', 'Den') });
    assert.equal(store.get(), undefined);
    draw();
    assert.equal(name(), 'Den');

    // Hidden with a frame asked for that never comes: what came before and
    // after it is applied all the same.
    transport.onMessage({ t: 'snap', sub: id, seq: 1, data: room('!1:b', 'Hall') });
    page.document = { visibilityState: 'hidden' };
    transport.onMessage({ t: 'snap', sub: id, seq: 2, data: room('!1:b', 'Attic') });
    await wait(200);
    assert.equal(name(), 'Attic');
    assert.equal(frames.size, 0);

    let runs = 0;
    page.document = { visibilityState: 'visible' };
    withNextFrame(() => {
      runs += 1;
    });
    draw();
    await wait(200);
    assert.equal(runs, 1, 'run once, with the frame');
    replica.release(store);
  } finally {
    before.forEach(([name, descriptor]) => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete page[name];
    });
  }
});

test('a stream in use that never answers is asked again, then said to be silent, until it answers', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, client, replica } = setup();
  let checks = 0;
  client.check = () => {
    checks += 1;
  };
  let told = 0;
  replica.onSilent(() => {
    told += 1;
  });
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;

  t.mock.timers.tick(15_000);
  assert.equal(checks, 1, 'the bridge is checked');
  assert.equal(transport.last('sub').id, first, 'a late answer is waited for');
  assert.deepEqual(replica.silent(), []);

  t.mock.timers.tick(30_000);
  assert.deepEqual(replica.silent(), [store]);
  assert.equal(told, 1);
  assert.deepEqual(transport.last('unsub'), { t: 'unsub', id: first });
  const second = transport.last('sub').id;
  assert.notEqual(second, first, 'asked again');

  transport.onMessage({ t: 'snap', sub: second, seq: 0, data: { name: 'Room' } });
  assert.deepEqual(replica.silent(), [], 'an answer ends it at once');
  replica.flush();
  assert.equal(store.status, 'ready');
  t.mock.timers.tick(600_000);
  assert.equal(transport.last('sub').id, second, 'nothing is asked again after an answer');
});

test('a stream that answers late by design is not asked again before it does', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;
  t.mock.timers.tick(15_000);
  t.mock.timers.tick(20_000);
  transport.onMessage({ t: 'snap', sub: first, seq: 0, data: { name: 'Room' } });
  t.mock.timers.tick(600_000);
  assert.equal(transport.sent.filter((up) => up.t === 'sub').length, 1);
  assert.deepEqual(replica.silent(), []);
});

test('a silent stream is asked again a few times, then waits for Try Again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  [15_000, 30_000, 60_000, 120_000].forEach((ms) => t.mock.timers.tick(ms));
  const subs = () => transport.sent.filter((up) => up.t === 'sub').length;
  assert.equal(subs(), 4, 'opened, then asked again after each wait but the first');
  t.mock.timers.tick(600_000);
  assert.equal(subs(), 4, 'then left as it is');
  assert.deepEqual(replica.silent(), [store]);

  replica.askAgain();
  assert.equal(subs(), 5);
  assert.deepEqual(replica.silent(), [store], 'still said until it answers');
  t.mock.timers.tick(15_000);
  assert.equal(subs(), 5, 'the first wait again only checks');
  assert.deepEqual(replica.silent(), [store], 'and it is still said meanwhile');
  t.mock.timers.tick(30_000);
  assert.equal(subs(), 6, 'and the waits start over');
  assert.deepEqual(replica.silent(), [store]);
});

test('a silent stream nobody uses any more is not said to be silent', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  t.mock.timers.tick(15_000);
  t.mock.timers.tick(30_000);
  assert.deepEqual(replica.silent(), [store]);
  replica.release(store);
  assert.deepEqual(replica.silent(), []);
});

/** Runs the first `n` waits for a snapshot, one after the other (`SILENCE_WAITS`). */
const waitsRunOut = (t: TestContext, n: number) =>
  [15_000, 30_000, 60_000, 120_000].slice(0, n).forEach((ms) => t.mock.timers.tick(ms));

const lastOf = <T>(items: T[]): T => {
  assert.ok(items.length > 0);
  return items[items.length - 1];
};

const subsOf = (transport: FakeTransport) =>
  transport.sent.filter((up): up is Extract<Up, { t: 'sub' }> => up.t === 'sub');

test('a stream that keeps failing before its first snapshot is said not to have loaded, with its errors', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  resetDiagnostics();
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  // Each attempt fails at once; the retries wait up to 30 s.
  let failed = 0;
  const failLast = () => {
    const { id } = lastOf(subsOf(transport));
    transport.onMessage({ t: 'end', sub: id, error: { code: 'internal', message: 'no room' } });
    failed += 1;
  };
  failLast();
  for (let ms = 0; ms < 45_000; ms += 250) {
    t.mock.timers.tick(250);
    if (store.close) failLast();
  }
  assert.ok(failed >= 5, `failed ${failed} times`);
  assert.deepEqual(replica.silent(), [store], 'said once it waited long enough');
  const lines = diagnosticsReport().entries.filter((entry) => entry.kind === 'stream-silent');
  assert.equal(lastOf(lines).error, 'internal');
  assert.ok(Number(lastOf(lines).ended) >= 5, 'with how often it ended');
  // Its retries go on, and the first snapshot ends it.
  t.mock.timers.tick(30_000);
  const { id } = lastOf(subsOf(transport));
  assert.ok(store.close, 'retried');
  transport.onMessage({ t: 'snap', sub: id, seq: 0, data: { name: 'Room' } } as Down);
  assert.deepEqual(replica.silent(), []);
  replica.release(store);
});

test('a stream the backend ended for good before any snapshot is said not to have loaded, and Try Again opens it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  transport.onMessage({
    t: 'end',
    sub: transport.last('sub').id,
    error: { code: 'bad_request', message: 'no such room' },
  });
  waitsRunOut(t, 2);
  assert.equal(subsOf(transport).length, 1, 'not asked again on its own');
  assert.deepEqual(replica.silent(), [store]);
  replica.askAgain();
  assert.equal(subsOf(transport).length, 2);
  replica.release(store);
});

test('a message the homeserver does not have is asked for once, until the user goes to it again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const asked = (focus: { t: 'event'; eventId: string } | { t: 'live' }, error: object) => {
    const before = subsOf(transport).length;
    const params = { roomId: '!r:b', focus, showHidden: false };
    const store = replica.store('timeline', params, '@a:b', undefined);
    replica.retain(store);
    const { id } = lastOf(subsOf(transport));
    transport.onMessage({ t: 'end', sub: id, error } as Down);
    t.mock.timers.tick(5000);
    const times = subsOf(transport).length - before;
    replica.release(store);
    return times;
  };
  const gone = { code: 'matrix', message: 'gone', matrix: { errcode: 'M_NOT_FOUND', status: 404 } };
  const event = { t: 'event', eventId: '$gone' } as const;
  assert.equal(asked(event, gone), 1);
  assert.equal(asked(event, gone), 1, 'gone to again');
  assert.equal(asked(event, { code: 'not_found', message: 'no room' }), 2, 'the room can come');
  assert.equal(asked({ t: 'live' }, gone), 2);
});

test('a stream of a sign-in ended when its account starts again is opened once more, and waits for it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, client, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', 'sign-in-1');
  replica.retain(store);
  const cancel = () =>
    transport.onMessage({
      t: 'end',
      sub: transport.last('sub').id,
      error: { code: 'cancelled', message: 'logged out' },
    });
  transport.onMessage({
    t: 'snap',
    sub: transport.last('sub').id,
    seq: 0,
    data: { name: 'Room' },
  } as Down);
  replica.flush();
  // The account restarts (a clear of its cache) and no page saw it stop.
  cancel();
  t.mock.timers.tick(500);
  assert.equal(subsOf(transport).length, 2, 'opened once more');
  assert.equal(transport.last('sub').signIn, 'sign-in-1', 'for the same sign-in');
  // Refused again: that sign-in is over. Never again before a snapshot.
  cancel();
  waitsRunOut(t, 4);
  assert.equal(subsOf(transport).length, 2);
  // A snapshot allows another time.
  replica.reopen('@a:b', 'sign-in-1');
  transport.onMessage({
    t: 'snap',
    sub: transport.last('sub').id,
    seq: 0,
    data: { name: 'Room' },
  } as Down);
  replica.flush();
  cancel();
  t.mock.timers.tick(500);
  assert.equal(subsOf(transport).length, 4);
  // Never once nothing reaches the backend.
  client.freeze('Dirac was updated.');
  transport.onMessage({
    t: 'snap',
    sub: transport.last('sub').id,
    seq: 0,
    data: { name: 'Room' },
  } as Down);
  cancel();
  waitsRunOut(t, 4);
  assert.equal(subsOf(transport).length, 4);
  replica.release(store);
});

test('a stream bound to no sign-in that was cancelled is not opened again on its own', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  transport.onMessage({
    t: 'end',
    sub: transport.last('sub').id,
    error: { code: 'cancelled', message: 'logged out' },
  });
  t.mock.timers.tick(10_000);
  assert.equal(subsOf(transport).length, 1);
  replica.release(store);
});

test('a stream opened again after a lost message waits for its new snapshot', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;
  transport.onMessage({ t: 'snap', sub: first, seq: 0, data: { name: 'Room' } } as Down);
  replica.flush();
  // Message 1 went missing: the client opens it again, whose snapshot is lost too.
  transport.onMessage({ t: 'snap', sub: first, seq: 2, data: { name: 'Room' } } as Down);
  const second = transport.last('sub').id;
  assert.notEqual(second, first);
  waitsRunOut(t, 2);
  assert.deepEqual(replica.silent(), [store], 'said, though what it held stays');
  assert.notEqual(transport.last('sub').id, second, 'and asked again');
  assert.deepEqual(store.get(), { name: 'Room' });
  replica.release(store);
});

test('a snapshot applied late never ends the wait of a newer subscription', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  const first = transport.last('sub').id;
  transport.onMessage({ t: 'snap', sub: first, seq: 0, data: { name: 'Room' } } as Down);
  transport.onMessage({ t: 'end', sub: first, error: { code: 'internal', message: 'lost' } });
  // The retry opens before the frame applied what came.
  t.mock.timers.tick(500);
  const second = transport.last('sub').id;
  assert.notEqual(second, first);
  replica.flush();
  waitsRunOut(t, 2);
  assert.deepEqual(replica.silent(), [store]);
  replica.release(store);
});

test('a stream that lingers after its last user is not said to be silent, nor asked again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const transport = new FakeTransport();
  const replica = new Replica(new BackendClient(transport), {
    schedule: () => undefined,
    linger: 3000,
  });
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', undefined);
  replica.retain(store);
  t.mock.timers.tick(15_000);
  t.mock.timers.tick(29_000);
  replica.release(store);
  t.mock.timers.tick(1_000);
  assert.deepEqual(replica.silent(), []);
  assert.equal(subsOf(transport).length, 1);
  // Used again while it lingers: it is said again.
  replica.retain(store);
  assert.deepEqual(replica.silent(), [store]);
  replica.release(store);
  assert.deepEqual(replica.silent(), []);
});

test('a silent stream of a sign-in that is forgotten is no longer said to be silent', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { replica } = setup();
  let told = 0;
  replica.onSilent(() => {
    told += 1;
  });
  const store = replica.store('room', { roomId: '!r:b' }, '@a:b', 'sign-in-1');
  replica.retain(store);
  waitsRunOut(t, 2);
  assert.deepEqual(replica.silent(), [store]);
  replica.forgetSignIn('@a:b', 'sign-in-1');
  assert.deepEqual(replica.silent(), []);
  assert.equal(told, 2);
});

test('streams that answer late by design are never said to be silent, nor asked again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const late = [
    replica.store('accountData', { type: 'm.direct', afterSync: true }, '@a:b', undefined),
    replica.store('searchIndex', {}, '@a:b', undefined),
    replica.store('recentEmoji', {}, '@a:b', undefined),
    replica.store('presence', { roomId: '!r:b' }, '@a:b', undefined),
    replica.store('userRooms', { userId: '@c:d' }, '@a:b', undefined),
    replica.store('userVerification', { userId: '@c:d' }, '@a:b', undefined),
  ];
  late.forEach((store) => replica.retain(store as never));
  waitsRunOut(t, 4);
  assert.equal(subsOf(transport).length, late.length);
  assert.deepEqual(replica.silent(), []);
  // The same stream without the wait by design is watched.
  const now = replica.store('accountData', { type: 'm.direct' }, '@a:b', undefined);
  replica.retain(now);
  waitsRunOut(t, 2);
  assert.deepEqual(replica.silent(), [now]);
});

test('a replacement connection waits for its own snapshot and keeps the previous one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { transport, replica } = setup();
  const store = replica.store('rooms', {}, '@a:b', undefined);
  replica.retain(store);
  transport.onMessage({
    t: 'snap',
    sub: transport.last('sub').id,
    seq: 0,
    data: [room('!r:b', 'Kept')],
  });
  replica.flush();
  transport.onReattached?.();
  transport.onMessage({ t: 'res', id: transport.last('req').id, ok: true, result: {} });
  await Promise.resolve();
  const reopened = transport.last('sub').id;
  waitsRunOut(t, 2);
  assert.deepEqual(replica.silent(), [store]);
  assert.notEqual(transport.last('sub').id, reopened);
  assert.equal(store.all()[0].name, 'Kept');
  replica.release(store);
});
