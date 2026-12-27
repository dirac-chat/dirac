import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { badMediaServer, disguisedAsScreen, fields, frame, frames, left, moved, unencrypted, unmuted } from './bad-media-server.mjs';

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
  assert.equal(fields(fields(fields(moved()).get(24)).get(1)).get(2).toString(), 'elsewhere');
  assert.deepEqual(moved(false), bytes(0xc2, 1, 0));
  assert.deepEqual(left(), wrap(8, bytes(8, 1, 24, 2)));
});

test('a track said to be unencrypted is the same one but for that', () => {
  const said = fields(unencrypted(fields(published).get(6))).get(6);
  assert.equal(fields(said).get(1).toString(), 'mine');
  // A message that comes twice is one, of both (protobuf's rule); the reader here keeps the last.
  assert.equal(fields(fields(said).get(2), 0).get(16), 0);
});

test('a microphone said to be a screen is one, unencrypted', () => {
  const said = fields(disguisedAsScreen(fields(published).get(6))).get(6);
  // Each part that comes again adds to the one before.
  const tracks = [];
  for (let at = 0; at < said.length; at += 2 + said[at + 1]) {
    if (said[at] === 0x12) tracks.push(said.subarray(at + 2, at + 2 + said[at + 1]));
  }
  const track = Buffer.concat(tracks);
  assert.equal(fields(track).get(1).toString(), 'TR_a');
  assert.deepEqual([2, 9, 16].map((one) => fields(track, 0).get(one)), [1, 3, 0]);
});

/** A server that says `all` to whoever connects, and what is heard of it through a harmful one. */
const heardThrough = async (t, all, prepare) => {
  const behind = http.createServer();
  behind.on('upgrade', (request, socket) => {
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(Buffer.concat(all.map(frame)));
    socket.on('error', () => {});
    t.after(() => socket.destroy());
  });
  const listen = (server) => new Promise((done) => { server.listen(0, '127.0.0.1', () => done(server.address().port)); });
  const bad = badMediaServer({ port: await listen(behind), nags: false });
  prepare(bad);
  const port = await listen(bad.server);
  t.after(() => [behind, bad.server].forEach((one) => { one.closeAllConnections(); one.close(); }));
  const socket = new WebSocket(`ws://127.0.0.1:${port}/rtc`);
  socket.binaryType = 'arraybuffer';
  const got = [];
  socket.onmessage = ({ data }) => got.push(Buffer.from(data));
  while (got.length < all.length) await new Promise((next) => { setTimeout(next, 10); });
  return got;
};

test('only what was published before is told late where that is asked for', async (t) => {
  const track = (name) => wrap(6, Buffer.concat([text(1, name), wrap(2, text(1, `TR_${name}`))]));
  let harmful;
  const got = await heardThrough(t, [track('a'), track('a'), track('b')], (bad) => {
    harmful = bad;
    bad.hold(200, { known: true });
  });
  assert.deepEqual(got.map((one) => fields(fields(one).get(6)).get(1).toString()), ['a', 'b', 'a']);
  assert.equal(harmful.republished(), 1);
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
  const mutes = () => got.filter(([what]) => what === 9).length;
  await new Promise((next) => { setTimeout(next, 500); });
  const before = mutes();
  bad.unmute('audio');
  bad.unmute('video');
  await new Promise((next) => { setTimeout(next, 100); });
  assert.equal(mutes(), before + 1);
  assert.equal(bad.move({ named: false }), 1);
  const closed = new Promise((done) => { socket.onclose = done; });
  assert.equal(bad.rejoin(), 1);
  await closed;
  assert.equal(got.at(-1)[0], 8);
});
