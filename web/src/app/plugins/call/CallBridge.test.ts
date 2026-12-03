import test from 'node:test';
import assert from 'node:assert/strict';
import type { BackendClient } from '../../../backend/client';
import type { CallUpdate } from '../../../backend/protocol.gen';
import { CallBridge } from './CallBridge';

const ORIGIN = 'https://app.example.org';
// The page the bridge runs in (read when a bridge is made): messages arrive
// as `message` events.
const page = new EventTarget();
Object.assign(globalThis, { window: Object.assign(page, { location: { origin: ORIGIN } }) });

const WIDGET = 'widget-1';
const MEMBER = 'org.matrix.msc3401.call.member';

/** A bridge with a stand-in iframe and backend; what each side was given. */
const bridge = (onConnected?: () => void) => {
  const toPage: unknown[] = [];
  const toDriver: Array<{ callId: string; message: Record<string, unknown> }> = [];
  let driver: ((update: CallUpdate) => void) | undefined;
  const contentWindow = {
    postMessage: (message: unknown, origin: string) => {
      assert.equal(origin, ORIGIN);
      toPage.push(message);
    },
  };
  const client = {
    subscribe: (
      _stream: string,
      _params: unknown,
      _account: string,
      handlers: { snapshot: (update: CallUpdate) => void }
    ) => {
      driver = handlers.snapshot;
      return () => undefined;
    },
    request: async (_method: string, params: { callId: string; message: string }) => {
      toDriver.push({ callId: params.callId, message: JSON.parse(params.message) });
    },
  } as unknown as BackendClient;
  const made = new CallBridge({
    client,
    account: '@me:example.org',
    roomId: '!room:example.org',
    widgetId: WIDGET,
    url: `${ORIGIN}/element-call/`,
    iframe: { contentWindow } as unknown as HTMLIFrameElement,
    onConnected,
  });
  /** A message from the widget, as the page hears it. */
  const fromWidget = (data: Record<string, unknown>, source: unknown = contentWindow) => {
    const event = new Event('message') as Event & {
      data: unknown;
      source: unknown;
      origin: string;
    };
    Object.assign(event, { data: { widgetId: WIDGET, ...data }, source, origin: ORIGIN });
    page.dispatchEvent(event);
  };
  const fromDriver = (update: CallUpdate) => driver?.(update);
  return { made, toPage, toDriver, fromWidget, fromDriver };
};

const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

const membership = (requestId: string, extra: Record<string, unknown>) => ({
  api: 'fromWidget',
  requestId,
  action: 'send_event',
  data: { type: MEMBER, state_key: '_@me:example.org_DEVICE_m.call', ...extra },
});

const answer = (request: Record<string, unknown>, response: Record<string, unknown>) =>
  JSON.stringify({ widgetId: WIDGET, ...request, response });

test("the call connects on the driver's success answer to the widget's joining membership", async () => {
  let connected = 0;
  const { made, fromWidget, fromDriver } = bridge(() => {
    connected += 1;
  });
  fromDriver({ t: 'started', callId: 'call-1' } as CallUpdate);
  const delayedLeave = membership('leave-later', { content: {}, delay: 8000 });
  const empty = membership('leave', { content: {} });
  const refused = membership('refused', { content: { application: 'm.call' } });
  const join = membership('join', { content: { application: 'm.call' } });
  [delayedLeave, empty, refused, join].forEach((request) => fromWidget(request));
  fromDriver({ t: 'toWidget', message: answer(delayedLeave, { delay_id: 'd' }) } as CallUpdate);
  fromDriver({ t: 'toWidget', message: answer(empty, { event_id: '$e' }) } as CallUpdate);
  fromDriver({
    t: 'toWidget',
    message: answer(refused, { error: { message: 'no' } }),
  } as CallUpdate);
  assert.equal(connected, 0, 'a delayed leave, a leave or a refused join does not connect');
  fromDriver({ t: 'toWidget', message: answer(join, { event_id: '$j' }) } as CallUpdate);
  assert.equal(connected, 1);
  made.stop();
});

test('what the widget says before the driver runs reaches it once it does', async () => {
  const { made, toDriver, fromWidget, fromDriver } = bridge();
  fromWidget({ api: 'fromWidget', requestId: 'early', action: 'content_loaded', data: {} });
  assert.equal(toDriver.length, 0);
  fromDriver({ t: 'started', callId: 'call-2' } as CallUpdate);
  await settle();
  assert.deepEqual(
    toDriver.map(({ callId, message }) => [callId, message.requestId]),
    [['call-2', 'early']]
  );
  made.stop();
});

test('only the iframe of the call is heard', async () => {
  const { made, toDriver, fromWidget, fromDriver } = bridge();
  fromDriver({ t: 'started', callId: 'call-3' } as CallUpdate);
  const request = { api: 'fromWidget', requestId: 'r', action: 'content_loaded', data: {} };
  fromWidget(request, { postMessage: () => undefined });
  fromWidget({ ...request, widgetId: 'another-widget' });
  await settle();
  assert.equal(toDriver.length, 0);
  fromWidget(request);
  await settle();
  assert.equal(toDriver.length, 1);
  made.stop();
});

test("the app's own requests are answered here, and host actions are answered by the app", async () => {
  const { made, toPage, toDriver, fromWidget, fromDriver } = bridge();
  fromDriver({ t: 'started', callId: 'call-4' } as CallUpdate);
  const asked = made.send('io.element.device_mute', { audio_enabled: false });
  const sent = toPage[0] as { requestId: string; api: string };
  assert.equal(sent.api, 'toWidget');
  fromWidget({ ...sent, data: {}, response: { audio_enabled: false } });
  assert.deepEqual(await asked, { audio_enabled: false });

  let heard = '';
  made.on('action:im.vector.hangup', (event) => {
    heard = (event.detail as { action: string }).action;
  });
  fromWidget({ api: 'fromWidget', requestId: 'h', action: 'im.vector.hangup', data: {} });
  await settle();
  assert.equal(heard, 'im.vector.hangup');
  assert.equal(toDriver.length, 0, 'neither reaches the driver');
  assert.deepEqual((toPage[1] as { response: unknown }).response, {});
  made.stop();
});

test('the widget cannot pile up messages before the call starts', async () => {
  const { toPage, toDriver, fromWidget, fromDriver } = bridge();
  for (let i = 0; i < 100; i += 1) {
    fromWidget({ api: 'fromWidget', requestId: `r${i}`, action: 'content_loaded', data: {} });
  }
  // One far too large.
  fromWidget({
    api: 'fromWidget',
    requestId: 'big',
    action: 'send_event',
    data: { type: 'm.reaction', content: { key: 'x'.repeat(300 * 1024) } },
  });
  // What did not fit is answered with an error at once.
  const refused = toPage as Array<{ requestId: string; response?: { error?: unknown } }>;
  assert.equal(refused.length, 37);
  assert.ok(refused.every((message) => message.response?.error));
  assert.ok(refused.some((message) => message.requestId === 'big'));
  fromDriver({ t: 'started', callId: 'call-1' });
  await settle();
  assert.equal(toDriver.length, 64);
  assert.deepEqual(
    toDriver.map((each) => each.message.requestId),
    Array.from({ length: 64 }, (_, i) => `r${i}`)
  );
});

test('a message over the size limit is refused even when few wait', async () => {
  const { toPage, toDriver, fromWidget, fromDriver } = bridge();
  fromWidget({ api: 'fromWidget', requestId: 'small', action: 'content_loaded', data: {} });
  fromWidget({
    api: 'fromWidget',
    requestId: 'big',
    action: 'send_event',
    data: { type: 'm.reaction', content: { key: 'x'.repeat(300 * 1024) } },
  });
  fromWidget({ api: 'fromWidget', requestId: 'after', action: 'content_loaded', data: {} });
  const answered = toPage as Array<{ requestId: string; response?: { error?: unknown } }>;
  assert.deepEqual(
    answered.map((message) => [message.requestId, Boolean(message.response?.error)]),
    [['big', true]]
  );
  fromDriver({ t: 'started', callId: 'call-5' });
  await settle();
  assert.deepEqual(
    toDriver.map((each) => each.message.requestId),
    ['small', 'after']
  );
});

test('a join refused before the call starts never connects it', async () => {
  let connected = 0;
  const { made, fromWidget, fromDriver } = bridge(() => {
    connected += 1;
  });
  for (let i = 0; i < 64; i += 1) {
    fromWidget({ api: 'fromWidget', requestId: `r${i}`, action: 'content_loaded', data: {} });
  }
  const join = membership('join', { content: { application: 'm.call' } });
  fromWidget(join);
  fromDriver({ t: 'started', callId: 'call-6' } as CallUpdate);
  await settle();
  // An answer under its request ID, from wherever, is not the answer to a
  // join that reached the driver.
  fromDriver({ t: 'toWidget', message: answer(join, { event_id: '$j' }) } as CallUpdate);
  assert.equal(connected, 0);
  made.stop();
});

test('old call servers are asked of the running call by its ID, never of a room', async () => {
  const asked: Array<[string, unknown]> = [];
  let driver: ((update: CallUpdate) => void) | undefined;
  const client = {
    subscribe: (
      _stream: string,
      _params: unknown,
      _account: string,
      handlers: { snapshot: (update: CallUpdate) => void }
    ) => {
      driver = handlers.snapshot;
      return () => undefined;
    },
    request: async (method: string, params: unknown) => {
      asked.push([method, params]);
      return { members: [{ userId: '@bob:example.org', deviceId: 'BOB', host: 'jwt.example' }] };
    },
  } as unknown as BackendClient;
  const made = new CallBridge({
    client,
    account: '@me:example.org',
    roomId: '!room:example.org',
    widgetId: WIDGET,
    url: `${ORIGIN}/element-call/`,
    iframe: { contentWindow: { postMessage: () => undefined } } as unknown as HTMLIFrameElement,
  });
  assert.deepEqual(await made.oldServers(), [], 'nothing before the call runs');
  assert.deepEqual(asked, []);
  driver?.({ t: 'started', callId: 'call-9' } as CallUpdate);
  assert.deepEqual(await made.oldServers(), [
    { userId: '@bob:example.org', deviceId: 'BOB', host: 'jwt.example' },
  ]);
  assert.deepEqual(asked, [['call.oldServers', { callId: 'call-9' }]]);
  made.stop();
  assert.deepEqual(await made.oldServers(), [], 'nothing once it is over');
  assert.equal(asked.length, 1);
});
