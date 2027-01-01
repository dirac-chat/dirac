import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { behindGate, testGate } from './test-gate.mjs';

const listen = async (t, server) => {
  const sockets = new Set();
  server.on('connection', (one) => sockets.add(one));
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { sockets.forEach((one) => one.destroy()); server.close(); });
  return server.address().port;
};
/** Writes `text` as it is, and gives back all that comes until the other side has closed or is quiet. */
const say = (port, text, then) =>
  new Promise((done) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let all = '';
    const quiet = () => { socket.destroy(); done(all); };
    let timer = setTimeout(quiet, 400);
    socket.on('data', (part) => {
      all += part;
      clearTimeout(timer);
      timer = setTimeout(quiet, 400);
      if (then && all.includes('101 ')) { socket.write(then); then = undefined; }
    });
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); done(all); });
  });
const line = (method, path, more = '') => `${method} ${path} HTTP/1.1\r\nHost: x\r\n${more}\r\n`;
const UPGRADE = 'Connection: Upgrade\r\nUpgrade: websocket\r\n';

/** Three servers that keep what reaches them, behind a gate; `agrees` is whether they take an upgrade. */
const behind = async (t, { agrees = true, open, origin } = {}) => {
  const refused = [];
  const seen = [];
  const make = async (name) => {
    const server = http.createServer({ maxHeaderSize: 65_536 }, (asked, answer) => {
      seen.push(`${name} ${asked.method} ${asked.url}`);
      let size = 0;
      asked.on('data', (part) => { size += part.length; });
      asked.on('end', () => answer.end(`${name} got ${size}`));
    });
    server.on('upgrade', (asked, socket, head) => {
      seen.push(`${name} upgrade ${asked.url}`);
      socket.on('error', () => {});
      if (!agrees) {
        socket.write(`HTTP/1.1 200 OK\r\n${agrees === false ? UPGRADE : ''}Content-Length: 2\r\n\r\nno`);
        socket.on('data', (part) => seen.push(`${name} past the gate: ${part}`));
        return;
      }
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.write(head);
      socket.pipe(socket);
    });
    return listen(t, server);
  };
  const ports = { homeserver: await make('homeserver'), service: await make('service'), media: await make('media') };
  const gate = testGate({ ports, open, origin, refused: (asked) => refused.push(asked) });
  return { seen, refused, port: await listen(t, gate) };
};

test('what a call needs is let through, and by the methods it needs it', () => {
  for (const [method, path, server] of [
    ['GET', '/_matrix/client/versions', 'homeserver'],
    ['GET', '/.well-known/matrix/client', 'homeserver'],
    ['POST', '/_matrix/client/v3/login', 'homeserver'],
    ['POST', '/_matrix/client/unstable/org.matrix.simplified_msc3575/sync?pos=1&timeout=0', 'homeserver'],
    ['PUT', '/_matrix/client/v3/rooms/%21hall%3Acalls.test/send/m.room.encrypted/t1', 'homeserver'],
    ['PUT', '/_matrix/client/v3/rooms/!hall:calls.test/state/m.room.topic/', 'homeserver'],
    ['GET', '/_matrix/client/v1/media/download/calls.test/abc', 'homeserver'],
    ['POST', '/_matrix/client/v3/createRoom', 'homeserver'],
    ['OPTIONS', '/_matrix/client/v3/sync', 'homeserver'],
    ['POST', '/sfu/get', 'service'],
    ['POST', '/get_token', 'service'],
    ['GET', '/rtc?access_token=t', 'media'],
    ['GET', '/rtc/v1/validate', 'media'],
    // A telephone's offer is in it.
    ['GET', `/rtc/v1?join_request=${'a'.repeat(12_000)}`, 'media'],
  ]) assert.equal(behindGate(method, path), server, `${method} ${path}`);
});

test('all else is not, whatever it would become once it is tidied up or decoded', () => {
  for (const path of [
    undefined, '', '*', '/', '//', 'http://[', '//x/_matrix/client/versions', 'http://gate/_matrix/client/versions',
    '/_synapse/admin/v1/register', '/_matrix/federation/v1/version', '/_matrix/key/v2/server', '/_matrix/media/v3/config',
    '/twirp/livekit.RoomService/ListRooms', '/rtcx', '/rtc/', '/rtc/v2', '/RTC', '/sfu/get/', '/sfu/../rtc',
    '/_matrix/client/v3/register', '/_matrix/client/v3/Register', '/_matrix/client/r0/register/available',
    '/_matrix/client/unstable/register', '/_matrix/client/v3/%72egister', '/_matrix/client/v3//register',
    '/_matrix/client/v3/./register', '/_matrix/client/%76%33/login', '/_matrix%2Fclient/v3/login', '/_matrix/client\\v3\\register',
    '/_matrix/client/v3/constructor', '/_matrix/client/constructor/name', '/_matrix/client/v3', '/_matrix/client/v3/',
    '/_matrix/client/r0/login', '/_matrix/client/v3/deactivate', '/_matrix/client/v3/search', '/_matrix/client/unstable/sync',
    '/_matrix/client/v1/admin/whois', '/_matrix/client/unstable/admin/x',
    '/_synapse/admin/v1/users/../../../../_matrix/client/versions', '/_matrix/client/v3/../../../_synapse/admin',
    '/_matrix/client/v3/%2e%2e/register', '/_matrix/client/v3/rooms/%2e%2e/%2E%2E/register',
    '/_matrix/client/v3/rooms/a%2F..%2F..%2Fregister', '/_matrix/client/v3/rooms/a%252Fb', '/_matrix/client/v3/rooms//state',
    '/twirp/livekit.RoomService/ListRooms/../../../rtc', '/_matrix/client/versions#x', '/_matrix/client/versions\t',
    `/_matrix/client/v3/rooms/${'a'.repeat(2_100)}`, `/rtc/v1?join_request=${'a'.repeat(30_000)}`,
  ]) assert.equal(behindGate('GET', path), undefined, path);
  for (const [method, path] of [
    ['CONNECT', '/rtc'], ['TRACE', '/_matrix/client/versions'], ['PATCH', '/_matrix/client/v3/login'],
    ['POST', '/rtc'], ['GET', '/sfu/get'], ['POST', '/_matrix/client/versions'], [undefined, '/rtc'],
    ['POST', '/_matrix/client/v3/account/password'], ['POST', '/_matrix/client/v3/account/deactivate'], ['DELETE', '/_matrix/client/v3/sync'],
  ]) assert.equal(behindGate(method, path), undefined, `${method} ${path}`);
});

test('a request comes through as it was, and nothing that is refused reaches a server', async (t) => {
  const { seen, refused, port } = await behind(t);
  const body = 'as it was said';
  const answer = await fetch(`http://127.0.0.1:${port}/_matrix/client/v3/login`, { method: 'POST', body });
  assert.equal(await answer.text(), `homeserver got ${body.length}`);
  assert.deepEqual(seen.splice(0), ['homeserver POST /_matrix/client/v3/login']);
  for (const path of ['/_matrix/client/v3/%72egister', '/_matrix/client/v3//register', '//x/_matrix/client/versions',
    '/_synapse/admin/v1/users/../../../../_matrix/client/versions', '/twirp/livekit.RoomService/ListRooms/../../../rtc']) {
    assert.match(await say(port, line('GET', path)), /^HTTP\/1\.1 404 /, path);
    assert.deepEqual(refused.splice(0), [`GET ${path}`]);
  }
  assert.deepEqual(seen, []);
});

test('no request ends it, however it is made', async (t) => {
  const { port } = await behind(t);
  const thrown = [];
  const keep = (error) => thrown.push(error.code ?? error.message);
  process.on('uncaughtException', keep);
  t.after(() => process.off('uncaughtException', keep));
  const bad = [
    line('GET', '/_matrix/client/versions', 'Trailer: x\r\n'), line('GET', '/rtc', `${UPGRADE}Trailer: x\r\n`),
    line('POST', '/sfu/get', 'Trailer: x\r\nTE: trailers\r\nExpect: 100-continue\r\nContent-Length: 0\r\n'),
    line('GET', '//'), line('GET', 'http://['), line('GET', '//', UPGRADE), line('GET', 'http://[', UPGRADE), line('OPTIONS', '*'),
    line('CONNECT', 'x:80'), 'GET\r\n\r\n', '\0\0\0', line('GET', '/rtc', `${UPGRADE}Content-Length: -1\r\n`), `GET /rtc HTTP/9\r\n\r\n`,
    line('GET', '/rtc', `X: ${'a'.repeat(40_000)}\r\n`), line('POST', '/sfu/get', 'Transfer-Encoding: chunked\r\n') + 'zz\r\n',
    line('POST', '/sfu/get', 'Content-Length: 5\r\nTransfer-Encoding: chunked\r\n') + '0\r\n\r\n',
  ];
  await Promise.all(bad.map((text) => say(port, text)));
  assert.deepEqual(thrown, []);
  assert.equal((await fetch(`http://127.0.0.1:${port}/_matrix/client/versions`)).status, 200);
});

test('too much is not taken, whether or not it says how much it is', async (t) => {
  const { port } = await behind(t);
  const much = Buffer.alloc((8 << 20) + 1);
  const at = `http://127.0.0.1:${port}/_matrix/client/v3/login`;
  const told = await fetch(at, { method: 'POST', body: much }).then(({ status }) => status, () => 'closed');
  assert.ok([413, 'closed'].includes(told), String(told));
  const body = new ReadableStream({ start(way) { way.enqueue(much); way.close(); } });
  const untold = await fetch(at, { method: 'POST', body, duplex: 'half' }).then(({ status }) => status, () => 'closed');
  assert.notEqual(untold, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/_matrix/client/versions`)).status, 200);
});

test('a socket stays only to the media server, and only once that agrees', async (t) => {
  const { seen, port } = await behind(t);
  assert.match(await say(port, line('GET', '/rtc?access_token=t', UPGRADE), 'hello'), /^HTTP\/1\.1 101 [^]*hello$/);
  assert.deepEqual(seen.splice(0), ['media upgrade /rtc?access_token=t']);
  const long = `/rtc/v1?join_request=${'a'.repeat(12_000)}`;
  assert.match(await say(port, line('GET', long, UPGRADE), 'hello'), /^HTTP\/1\.1 101 [^]*hello$/);
  assert.deepEqual(seen.splice(0), [`media upgrade ${long}`]);
  for (const path of ['/_matrix/client/versions', '/_matrix/client/v3/sync', '/sfu/get', '/rtc/../rtc', '/twirp/x']) {
    assert.equal(await say(port, line('GET', path, UPGRADE) + line('POST', '/_matrix/client/v3/register')), '', path);
  }
  assert.equal(await say(port, line('GET', '/rtc', 'Connection: Upgrade\r\nUpgrade: h2c\r\n')), '');
  assert.deepEqual(seen, []);
});

test('its own address before the path is taken off where it has one, and nobody else\'s', async (t) => {
  const origin = 'http://127.0.0.1:24885';
  const { seen, port } = await behind(t, { origin });
  assert.match(await say(port, line('GET', `${origin}/rtc/v1?a=b`, UPGRADE), 'hello'), /^HTTP\/1\.1 101 [^]*hello$/);
  assert.match(await say(port, line('GET', `${origin}/_matrix/client/versions`)), /^HTTP\/1\.1 200 /);
  assert.deepEqual(seen.splice(0), ['media upgrade /rtc/v1?a=b', 'homeserver GET /_matrix/client/versions']);
  for (const path of [origin, `${origin}//rtc`, `${origin}0/rtc`, `${origin}@x/rtc`, 'http://x/rtc', `${origin}${origin}/rtc`,
    `${origin}/_matrix/client/v3/register`]) {
    assert.equal(await say(port, line('GET', path, UPGRADE)), '', path);
    assert.match(await say(port, line('GET', path)), /^HTTP\/1\.1 404 /, path);
  }
  const shut = await behind(t);
  assert.equal(await say(shut.port, line('GET', `${origin}/rtc`, UPGRADE)), '');
  assert.deepEqual([...seen, ...shut.seen], []);
});

test('where the media server does not agree, nothing more reaches it over that socket', async (t) => {
  const second = line('POST', '/twirp/livekit.RoomService/ListRooms', 'Content-Length: 0\r\n');
  // Also where it says no with the words of a yes.
  for (const agrees of [null, false]) {
    const { seen, port } = await behind(t, { agrees });
    assert.equal(await say(port, line('GET', '/rtc', UPGRADE) + second), '');
    assert.deepEqual(seen, ['media upgrade /rtc']);
  }
});

test('it lets nothing through before it is opened', async (t) => {
  let open = false;
  const { seen, port } = await behind(t, { open: () => open });
  const at = `http://127.0.0.1:${port}/_matrix/client/versions`;
  assert.equal((await fetch(at)).status, 404);
  assert.equal(await say(port, line('GET', '/rtc', UPGRADE)), '');
  assert.deepEqual(seen, []);
  open = true;
  assert.equal((await fetch(at)).status, 200);
});
