import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { badMediaServer, fields, frame, frames, moved, unmuted } from './bad-media-server.mjs';

const bytes = (...all) => Buffer.from(all);
const text = (number, value) => Buffer.concat([bytes(number * 8 + 2, value.length), Buffer.from(value)]);
const wrap = (number, data) => Buffer.concat([bytes(number * 8 + 2, data.length), data]);
/** As LiveKit tells it: the client's name for the track, and the track with its number. */
const published = wrap(6, Buffer.concat([text(1, 'mine'), wrap(2, Buffer.concat([text(1, 'TR_a'), bytes(16, 1)]))]));
const answer = wrap(2, text(1, 'answer'));

test('frames of any size are taken apart as they come', () => {
  for (const size of [0, 5, 125, 126, 65_535, 65_536]) {
    const seen = [];
    const read = frames((whole, data) => seen.push([whole.length, data?.length]));
    const whole = Buffer.concat([frame(Buffer.alloc(size)), bytes(0x89, 0), frame(answer)]);
    for (let at = 0; at < whole.length; at += 1 + Math.floor(whole.length / 7)) {
      read(whole.subarray(at, at + 1 + Math.floor(whole.length / 7)));
    }
    assert.deepEqual(seen.map(([, data]) => data), [size, undefined, answer.length]);
  }
});

test('what the server never said is as LiveKit writes it', () => {
  assert.deepEqual(unmuted('TR_a'), wrap(9, text(1, 'TR_a')));
  assert.ok(fields(moved()).has(24));
});

test('a published track is told late, unmuted after that, and the room is moved when asked', async (t) => {
  const behind = http.createServer((_, response) => response.end('fine'));
  behind.on('upgrade', (request, socket) => {
    assert.equal(request.headers['sec-websocket-extensions'], undefined);
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(Buffer.concat([frame(published), frame(answer)]));
    socket.on('error', () => {});
    t.after(() => socket.destroy());
  });
  const listen = (server) => new Promise((done) => { server.listen(0, '127.0.0.1', () => done(server.address().port)); });
  const bad = badMediaServer({ port: await listen(behind), hold: 300 });
  const port = await listen(bad.server);
  t.after(() => [behind, bad.server].forEach((one) => { one.closeAllConnections(); one.close(); }));
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'fine');
  const began = Date.now();
  const got = [];
  const socket = new WebSocket(`ws://127.0.0.1:${port}/rtc`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }) => got.push([[...fields(Buffer.from(data)).keys()][0], Date.now() - began]);
  while (!got.some(([what]) => what === 9)) await new Promise((next) => { setTimeout(next, 10); });
  assert.deepEqual(got.slice(0, 3).map(([what]) => what), [2, 6, 9]);
  assert.ok(got[0][1] < 250 && got[1][1] >= 295);
  assert.equal(bad.move(), 1);
  while (!got.some(([what]) => what === 24)) await new Promise((next) => { setTimeout(next, 10); });
  socket.close();
});
