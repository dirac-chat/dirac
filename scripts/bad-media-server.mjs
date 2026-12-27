// A media server that means harm, for a test: a proxy before a LiveKit server
// that has it say things in an order, or say things, that an honest one does
// not. It touches only what the server tells in LiveKit's signalling
// (`SignalResponse` in LiveKit's published protocol); sound and pictures go
// their own way. What it does to each connection that goes through it:
//
//   - that a track is published is told late (`hold` ms), after the answer by
//     which the track can be sent already;
//   - then the server unmutes that track, again and again for as long;
//   - `move()` says that the server took everybody to another room, and
//     `move({ named: false })` says so without a room;
//   - `rejoin()` has everybody join anew, and `unmute(kind)` unmutes what they
//     published last, once;
//   - with `plain` it says that a track it was given encrypted is not, and with
//     `disguised` that a microphone is an unencrypted screen as well.
//
// Whoever listens at the server without the key must hear and see nothing of it.

import http from 'node:http';
import net from 'node:net';

const TRACK_PUBLISHED = 6;
const LEAVE = 8;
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
/** The fields of a message that have bytes, by their numbers, or with `kind` 0 those that are numbers; the last of each. */
export const fields = (data, kinds = 2) => {
  const found = new Map();
  let at = 0;
  while (at < data.length) {
    const [tag, start] = readVarint(data, at);
    const [value, next] = readVarint(data, start);
    const kind = tag % 8;
    if (kind === kinds) found.set(Math.floor(tag / 8), kind === 2 ? data.subarray(next, next + value) : value);
    if (kind === 2) at = next + value;
    else if (kind === 0) at = next;
    else at = start + (kind === 1 ? 8 : 4);
  }
  return found;
};

export const unmuted = (sid) => field(MUTE, field(1, sid));
/** A `LeaveRequest` that asks to come again: `can_reconnect`, and the action RECONNECT. */
export const left = () => field(LEAVE, [0x08, 1, 0x18, 2]);
/** The same track, whose `encryption` (16) is said once more, as NONE: the last counts. */
export const unencrypted = (published) =>
  field(TRACK_PUBLISHED, Buffer.concat([published, field(2, [0x80, 1, 0])]));
/** The same track, whose `type` (2) is said to be VIDEO, and its `source` (9) SCREEN_SHARE; unencrypted too. */
export const disguisedAsScreen = (published) =>
  unencrypted(Buffer.concat([published, field(2, [0x10, 1, 0x48, 3])]));
export const moved = (named = true) => field(ROOM_MOVED, named ? field(1, field(2, 'elsewhere')) : '');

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

/**
 * The proxy to the LiveKit server at `port` of this machine; it listens where its `server` is told to.
 *
 * @param {{ port: number, hold?: number, plain?: boolean, disguised?: boolean, nags?: boolean, comes?: (room: string) => Promise<unknown> }} given
 *   without `nags` it unmutes only when told to; `comes` is waited for before somebody who joins gets through
 */
export const badMediaServer = ({ port, hold: first = 3_000, plain = false, disguised = false, nags = true, comes }) => {
  const open = new Set();
  let hold = first;
  let known = false;
  let republished = 0;
  const server = http.createServer((request, response) => {
    const { method, url: path, headers } = request;
    const to = http.request({ host: '127.0.0.1', port, method, path, headers }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    to.on('error', () => response.destroy());
    request.pipe(to);
  });
  server.on('upgrade', async (request, client, first) => {
    client.on('error', () => {});
    if (comes) {
      const token =
        new URL(request.url ?? '/', 'http://bad').searchParams.get('access_token') ?? request.headers.authorization;
      const said = Buffer.from(token?.split('.')[1] ?? '', 'base64url').toString();
      await comes(JSON.parse(said || '{}').video?.room).catch(() => {});
    }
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
    const sids = {};
    const names = new Set();
    const one = {
      tell: (data) => tell(frame(data)),
      // As the server does, which closes the connection once it has said so.
      rejoin: () => {
        tell(frame(left()));
        later(() => client.end(), 100);
      },
      unmute: (kind) => sids[kind] && tell(frame(unmuted(sids[kind]))),
    };
    const end = () => {
      open.delete(one);
      timers.forEach((timer) => clearTimeout(timer));
      client.destroy();
      target.destroy();
    };
    [client, target].forEach((side) => side.on('close', end).on('error', end));
    // Compressed messages could not be read.
    const headers = request.rawHeaders.filter((_, at) => at % 2 === 0);
    const lines = headers.map((name, at) => `${name}: ${request.rawHeaders[at * 2 + 1]}`);
    const readable = lines.filter((line) => !/^sec-websocket-extensions:/i.test(line));
    target.write(`${request.method} ${request.url} HTTP/1.1\r\n${readable.join('\r\n')}\r\n\r\n`);
    if (first.length > 0) target.write(first);
    client.pipe(target);

    const read = frames((whole, data) => {
      const published = data && fields(data).get(TRACK_PUBLISHED);
      if (!published) {
        tell(whole);
        return;
      }
      const track = fields(published).get(2) ?? Buffer.alloc(0);
      const sid = fields(track).get(1) ?? Buffer.alloc(0);
      // AUDIO is 0, which is left out.
      const kind = fields(track, 0).get(2) ? 'video' : 'audio';
      let says = plain ? frame(unencrypted(published)) : whole;
      if (disguised && kind === 'audio') says = frame(disguisedAsScreen(published));
      // A client that publishes a track once more calls it the same.
      const name = String(fields(published).get(1));
      const again = names.has(name);
      names.add(name);
      if (again) republished += 1;
      const late = again || !known ? hold : 0;
      later(() => {
        sids[kind] = sid;
        tell(says);
      }, late);
      for (let at = late + 5; nags && at < 2 * late; at += 200) later(() => tell(frame(unmuted(sid))), at);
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
  /** How many connections there were to tell it to. */
  const all = (act) => {
    open.forEach(act);
    return open.size;
  };
  return {
    server,
    move: ({ named = true } = {}) => all((one) => one.tell(moved(named))),
    rejoin: () => all((one) => one.rejoin()),
    /** @param {'audio' | 'video'} kind */
    unmute: (kind) => all((one) => one.unmute(kind)),
    /**
     * @param {number} ms by which what is published from now on is told late
     * @param {{ known?: boolean }} [which] `known`: only what its client had published before; the rest at once
     */
    hold: (ms, which = {}) => {
      hold = ms;
      known = which.known ?? false;
    },
    /** How many tracks a client published once more by the same connection. */
    republished: () => republished,
  };
};
