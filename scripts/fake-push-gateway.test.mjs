import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createFakePushGateway } from './fake-push-gateway.mjs';

const path = '/_matrix/push/v1/notify';
const payload = {
  notification: {
    event_id: '$event',
    room_id: '!room:example.test',
    prio: 'high',
    counts: { unread: 2 },
    devices: [{ app_id: 'chat.dirac.dev', pushkey: 'test-token', data: { tag: 'test-tag' } }],
  },
};

async function gateway(t) {
  const server = createFakePushGateway().listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function post(base, body) {
  return fetch(base + path, { method: 'POST', body });
}

test('acknowledges and records Matrix requests with room and event filtering', async (t) => {
  const base = await gateway(t);
  const response = await post(base, JSON.stringify(payload));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rejected: [] });

  const matching = new URLSearchParams({ room_id: payload.notification.room_id, event_id: '$event' });
  assert.deepEqual(await (await fetch(`${base}/captures?${matching}`)).json(), [payload]);
  assert.deepEqual(await (await fetch(`${base}/captures?event_id=missing`)).json(), []);
});

test('rejects invalid requests without capturing them', async (t) => {
  const base = await gateway(t);
  assert.equal((await fetch(base + '/unknown')).status, 404);
  assert.equal((await fetch(base + path)).status, 405);
  assert.equal((await post(base, '{')).status, 400);
  assert.equal((await post(base, '{"notification":{}}')).status, 400);
  assert.equal((await post(base, ' '.repeat(64 * 1024 + 1))).status, 413);
  assert.deepEqual(await (await fetch(base + '/captures')).json(), []);
});
