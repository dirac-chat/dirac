import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { roomToken } from '../web/tests/support/mediaToken.mjs';
import { callService } from './ios-calls-stand.mjs';

const listen = async (t, server) => {
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};
const read = (part) => JSON.parse(Buffer.from(part, 'base64url'));

test('a token is signed with the secret, for one device and one room', () => {
  const [head, body, sign] = roomToken({
    key: 'k', secret: 's', identity: '@ada:calls.test:ONE', room: '!hall:calls.test', now: 1000,
  }).split('.');
  assert.deepEqual(read(head), { alg: 'HS256', typ: 'JWT' });
  assert.equal(sign, createHmac('sha256', 's').update(`${head}.${body}`).digest('base64url'));
  const said = read(body);
  assert.equal(said.sub, '@ada:calls.test:ONE');
  assert.equal(said.video.room, '!hall:calls.test');
  assert.ok(said.nbf < 1000 && said.exp > 1000);
});

test('the call service gives a token to whom the homeserver knows, and to nobody else', async (t) => {
  const homeserver = await listen(t, http.createServer((request, response) => {
    const known = new URL(request.url, 'http://x').searchParams.get('access_token') === 'good';
    response.writeHead(known ? 200 : 401);
    response.end(JSON.stringify(known ? { sub: '@ada:calls.test' } : {}));
  }));
  const service = await listen(
    t,
    callService({ homeserver, livekit: 'ws://127.0.0.1:1', key: 'k', secret: 's' })
  );
  const ask = (token, path = '/sfu/get') => fetch(`${service}${path}`, {
    method: 'POST',
    body: JSON.stringify({ room: '!hall:calls.test', openid_token: { access_token: token }, device_id: 'ONE' }),
  });
  const given = await ask('good');
  assert.equal(given.status, 200);
  const { url, jwt } = await given.json();
  assert.equal(url, 'ws://127.0.0.1:1');
  assert.equal(read(jwt.split('.')[1]).sub, '@ada:calls.test:ONE');
  assert.equal((await ask('bad')).status, 403);
  assert.equal((await ask('good', '/get_token')).status, 404);
});
