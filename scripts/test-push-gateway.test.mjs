import assert from 'node:assert/strict';
import test from 'node:test';
import { startTestGateway } from './test-push-gateway.mjs';

const token = (digit) => digit.repeat(64);
const phone = { app_id: 'chat.dirac.dev.ios', pushkey: token('a'), data: { tag: 'test-tag', environment: 'sandbox' } };
const event = {
  event_id: '$event', room_id: '!room:example.test', prio: 'high', counts: { unread: 2 }, devices: [phone],
};

async function gateway(t, options) {
  const started = await startTestGateway(options);
  t.after(started.close);
  const base = `http://127.0.0.1:${started.port}`;
  return {
    base,
    notify: async (notification) => {
      const response = await fetch(`${base}/_matrix/push/v1/notify`, {
        method: 'POST', body: JSON.stringify({ notification }),
      });
      return [response.status, await response.json()];
    },
  };
}

test('Apple takes every kind of push the gateway sends, over HTTP/2', async (t) => {
  const { base, notify } = await gateway(t);
  const alone = { devices: [phone] };
  for (const notification of [
    event,
    { ...event, prio: 'low' },
    { ...alone, counts: { unread: 1 } },
    { ...alone, counts: {} },
    { devices: [{ ...phone, data: { ...phone.data, badge: false } }], counts: { unread: 1 } },
    { ...alone, wake: 'verification' },
  ]) assert.deepEqual(await notify(notification), [200, { rejected: [] }]);
  const captures = await (await fetch(`${base}/captures`)).json();
  assert.deepEqual(captures.map(({ type, priority }) => [type, priority]), [
    ['alert', 10], ['alert', 5], ['alert', 5], ['alert', 5], ['background', 5], ['background', 5],
  ]);
  const [{ topic, environment, payload }] = captures;
  assert.deepEqual([topic, environment], ['chat.dirac.dev', 'sandbox']);
  assert.deepEqual([payload.tag, payload.room_id, payload.event_id], ['test-tag', '!room:example.test', '$event']);
  assert.equal((await (await fetch(`${base}/captures?from=5`)).json()).length, 1);
});

test('a token Apple no longer knows is told to the homeserver', async (t) => {
  const { base, notify } = await gateway(t, { gone: new Set([token('b')]) });
  const answer = await notify({ ...event, devices: [phone, { ...phone, pushkey: token('b') }] });
  assert.deepEqual(answer, [200, { rejected: [token('b')] }]);
  assert.equal((await (await fetch(`${base}/captures`)).json()).length, 1);
});
