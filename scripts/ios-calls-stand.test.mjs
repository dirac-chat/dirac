import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { errorsIn, where, widgetSays } from '../web/tests/support/browserLog.mjs';
import { closings } from '../web/tests/support/mediaLog.mjs';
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

test('the media server says in its log whom it let go, when and why', () => {
  const line = (what, data) => `2030-01-02T03:04:05.678Z\tINFO\tlivekit\trtc/participant.go:1\t${what}\t${data}`;
  const lost = { participant: '@ada:calls.test:ONE', reason: 'PEER_CONNECTION_DISCONNECTED', clientInfo: { sdk: 'JS' } };
  assert.deepEqual(
    closings([
      'starting LiveKit server',
      line('participant active', JSON.stringify(lost)),
      line('participant closing', JSON.stringify(lost)),
      line('participant closing', '{"participant": "@ad'),
    ].join('\n')),
    [{ at: Date.UTC(2030, 0, 2, 3, 4, 5, 678), identity: '@ada:calls.test:ONE', reason: 'PEER_CONNECTION_DISCONNECTED' }]
  );
});

test("a browser's log has known words alone, whatever the page says", () => {
  const secrets = [
    '@ada:calls.test', '_@ada:calls.test_ABCDEFGHIJ_m.call', '1BCDEFGHIJ', '#hall:calls.test',
    '!hallway123:calls.test', '2001:db8::7', '192.0.2.7', 'AAECAwQFBgcICQoLDA0ODw', 'ab/cd/ef+gh==',
    'eyJhbGciOiJIUzI1NiJ9.e30.x', 'ada', 'calls.test',
  ];
  for (const one of secrets) {
    const part = encodeURIComponent(one);
    assert.equal(
      where(`http://127.0.0.1:24008/_matrix/client/v3/rooms/${part}/state/${part}?access_token=${part}#${part}`),
      ':24008/_matrix/client/v3/rooms/./state/.'
    );
    assert.equal(where(`https://${part}.example/${part}`).includes(one), false);
    assert.equal(errorsIn(`M_FORBIDDEN TypeError: ${one} may not`), 'M_FORBIDDEN TypeError');
    assert.equal(errorsIn(one), 'no known kind');
    assert.equal(widgetSays(`[widget-says] toWidget ${one} answered`), 'toWidget something else answered');
    assert.equal(widgetSays(`[widget-says] toWidget send_event ${one}`), 'toWidget send_event');
    assert.equal(widgetSays(`[widget-says] ${one} send_event answered`), undefined);
    assert.equal(widgetSays(one), undefined);
  }
  assert.equal(
    where('http://[2001:db8::7]:8448/_matrix/client/versions'), '…/_matrix/client/versions'
  );
  assert.equal(where('about:blank'), '…/.');
  assert.equal(where('no address'), '…');
  assert.equal(
    widgetSays('[widget-says] toWidget notify_capabilities answered'), 'toWidget notify_capabilities answered'
  );
});
