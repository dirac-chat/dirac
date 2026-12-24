import test from 'node:test';
import assert from 'node:assert/strict';
import { WebTransport, startHubAhead } from './webTransport';

type Handler = ((event: { data: unknown }) => void) | null;

/** The workers opened, in that order. */
let made: { name: string }[] = [];

/** Stands in for the browser's shared workers. */
class FakeSharedWorker {
  onerror: (() => void) | null = null;

  closed = false;

  sent: unknown[] = [];

  name: string;

  port: { onmessage: Handler; postMessage(message: unknown): void; close(): void };

  constructor(url: URL | string, options: { name: string }) {
    this.name = options.name;
    this.port = {
      onmessage: null,
      postMessage: (message) => this.sent.push(message),
      close: () => {
        this.closed = true;
      },
    };
    made.push(this);
  }

  say(data: unknown) {
    this.port.onmessage?.({ data });
  }
}
Object.assign(globalThis, { SharedWorker: FakeSharedWorker });
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: (_name: string, run: () => unknown) => {
      run();
      return Promise.resolve();
    },
  },
});

const settled = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
const hubs = () => made.filter(({ name }) => name === 'dirac-hub') as FakeSharedWorker[];
const kinds = ({ sent }: FakeSharedWorker) => sent.map((message) => (message as { t: string }).t);

/** A page's start, up to where its modules make the transport. */
const openAhead = async () => {
  made = [];
  startHubAhead();
  await settled();
  assert.equal(hubs().length, 1);
  return hubs()[0];
};

test('the transport takes over the hub opened ahead of it, once', async () => {
  const ahead = await openAhead();
  assert.deepEqual(ahead.sent, [], 'nothing is asked of it before');
  const transport = new WebTransport();
  await settled();
  assert.equal(hubs().length, 1, 'no second port to the hub');
  assert.deepEqual(kinds(ahead), ['sub', 'attach']);
  transport.close();
  assert.equal(ahead.closed, true);
  // A start tried again has a hub of its own.
  new WebTransport().close();
  assert.equal(hubs().length, 2);
});

test('what the hub said ahead is heard, before what it says after, once the transport is there', async () => {
  const ahead = await openAhead();
  ahead.say({ t: 'blocked', call: true, sends: false });
  ahead.say({ t: 'blocked', call: false, sends: true });
  const heard: string[] = [];
  const transport = new WebTransport({ onBlocked: (why) => heard.push(why) });
  assert.deepEqual(heard, [], 'not while it is made');
  await settled();
  ahead.say({ t: 'blocked', call: false, sends: false });
  assert.deepEqual(heard, ['call', 'sends', 'older']);
  transport.close();
});

test('a hub that did not load ahead is asked for again', async () => {
  const ahead = await openAhead();
  ahead.onerror?.();
  let failed = 0;
  const transport = new WebTransport({
    onAssetLoadFailure: () => {
      failed += 1;
    },
  });
  await settled();
  assert.equal(ahead.closed, true);
  assert.equal(hubs().length, 2);
  assert.equal(failed, 0);
  // One that fails then is told.
  hubs()[1].onerror?.();
  assert.equal(failed, 1);
  transport.close();
});
