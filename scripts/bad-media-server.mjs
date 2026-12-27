// A media server that means harm, for a test: a proxy before a LiveKit server
// that has it say things in an order, or say things, that an honest one does
// not. It touches only what the server tells in LiveKit's signalling
// (`SignalResponse` in LiveKit's published protocol); sound and pictures go
// their own way. What it does to each connection that goes through it:
//
//   - that a track is published is told late (`hold` ms), after the answer by
//     which the track can be sent already;
//   - then the server unmutes that track, again and again for as long;
//   - `move()` says that the server took everybody to another room.
//
// Whoever listens at the server without the key must hear and see nothing of it.

import http from 'node:http';
import net from 'node:net';

const TRACK_PUBLISHED = 6;
const MUTE = 9;
const ROOM_MOVED = 24;

const varint = (number) => {
  const bytes = [];
  let left = number;
  while (left > 127) {
    bytes.push((left % 128) + 128);
    left = Math.floor(left / 128);
  }
  return Buffer.from([...bytes, left]);
};
/** A field that has bytes: a text or another message. */
const field = (number, data) => {
  const bytes = Buffer.from(data);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
};
const readVarint = (data, at) => {
  let [value, times, next] = [0, 1, at];
  while (data[next] > 127) {
    value += (data[next] - 128) * times;
    times *= 128;
    next += 1;
  }
  return [value + data[next] * times, next + 1];
};
/** The fields of a message that have bytes, by their numbers; the last of each. */
export const fields = (data) => {
  const found = new Map();
  let at = 0;
  while (at < data.length) {
    const [tag, start] = readVarint(data, at);
    const [value, next] = readVarint(data, start);
    const kind = tag % 8;
    if (kind === 2) found.set(Math.floor(tag / 8), data.subarray(next, next + value));
    if (kind === 2) at = next + value;
    else if (kind === 0) at = next;
    else at = start + (kind === 1 ? 8 : 4);
  }
  return found;
};

export const unmuted = (sid) => field(MUTE, field(1, sid));
export const moved = () => field(ROOM_MOVED, field(1, field(2, 'elsewhere')));

/** A whole message as a server sends it (RFC 6455), without a mask. */
export const frame = (data) => {
  const { length } = data;
  if (length < 126) return Buffer.concat([Buffer.from([0x82, length]), data]);
  if (length < 65_536) return Buffer.concat([Buffer.from([0x82, 126, length >> 8, length & 255]), data]);
  const head = Buffer.alloc(10);
  head.writeUInt16BE(0x827f);
  head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, data]);
};

/** Takes a server's frames apart as they come: calls `each` with the whole frame, and what is in a message. */
export const frames = (each) => {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 2) {
      let length = rest[1] & 127;
      let start = 2;
      if (length === 126) start = 4;
      if (length === 127) start = 10;
      if (rest.length < start) return;
      if (length === 126) length = rest.readUInt16BE(2);
      if (length === 127) length = Number(rest.readBigUInt64BE(2));
      const end = start + length;
      if (rest.length < end) return;
      each(rest.subarray(0, end), rest[0] === 0x82 ? rest.subarray(start, end) : undefined);
      rest = rest.subarray(end);
    }
  };
};

/** The proxy to the LiveKit server at `port` of this machine; it listens where its `server` is told to. */
export const badMediaServer = ({ port, hold = 3_000 }) => {
  const open = new Set();
  const server = http.createServer((request, response) => {
    const { method, url: path, headers } = request;
    const to = http.request({ host: '127.0.0.1', port, method, path, headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    to.on('error', () => response.destroy());
    request.pipe(to);
  });
  server.on('upgrade', (request, client, first) => {
    const target = net.connect(port, '127.0.0.1');
    const timers = new Set();
    const later = (act, ms) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        act();
      }, ms);
      timers.add(timer);
    };
    const tell = (data) => client.writable && client.write(data);
    const one = { move: () => tell(frame(moved())) };
    const end = () => {
      open.delete(one);
      timers.forEach((timer) => clearTimeout(timer));
      client.destroy();
      target.destroy();
    };
    [client, target].forEach((side) => side.on('close', end).on('error', end));
    // Compressed messages could not be read.
    const names = request.rawHeaders.filter((_, at) => at % 2 === 0);
    const lines = names.map((name, at) => `${name}: ${request.rawHeaders[at * 2 + 1]}`);
    const plain = lines.filter((line) => !/^sec-websocket-extensions:/i.test(line));
    target.write(`${request.method} ${request.url} HTTP/1.1\r\n${plain.join('\r\n')}\r\n\r\n`);
    if (first.length > 0) target.write(first);
    client.pipe(target);

    const read = frames((whole, data) => {
      const published = data && fields(data).get(TRACK_PUBLISHED);
      if (!published) {
        tell(whole);
        return;
      }
      const sid = fields(fields(published).get(2) ?? Buffer.alloc(0)).get(1) ?? Buffer.alloc(0);
      later(() => tell(whole), hold);
      for (let at = hold + 5; at < 2 * hold; at += 200) later(() => tell(frame(unmuted(sid))), at);
    });
    let head = Buffer.alloc(0);
    target.on('data', (chunk) => {
      if (!head) {
        read(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf('\r\n\r\n');
      if (at < 0) return;
      const [answer, rest] = [head.subarray(0, at + 4), head.subarray(at + 4)];
      head = undefined;
      tell(answer);
      open.add(one);
      if (rest.length > 0) read(rest);
    });
  });
  return {
    server,
    /** How many connections there were to tell it to. */
    move: () => {
      const all = [...open];
      all.forEach((one) => one.move());
      return all.length;
    },
  };
};
