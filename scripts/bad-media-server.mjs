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
//     `disguised` that a microphone is an unencrypted screen as well;
//   - from the track on that `ignore(which)` names, it never answers what is offered, on every
//     connection or on as many of the next ones as it says;
//   - with `late(ms)` it gets each offer that much later, so that the way out stands later than the way in.
//
// Whoever listens at the server without the key must hear and see nothing of it.

import http from 'node:http';
import net from 'node:net';
import { asked, field, fields, frame, frames } from '../web/tests/support/signalling.mjs';

export { fields, frame, frames };

// Of a `SignalRequest`.
const OFFER = 1;
const ADD_TRACK = 4;
// Of a `SignalResponse`.
const TRACK_PUBLISHED = 6;
const LEAVE = 8;
const MUTE = 9;
const ROOM_MOVED = 24;

export const unmuted = (sid) => field(MUTE, field(1, sid));
/** A `LeaveRequest` that asks to come again: `can_reconnect`, and the action RECONNECT. */
export const left = () => field(LEAVE, [0x08, 1, 0x18, 2]);
/**
 * The same answer, with numbers of its track said once more: the last counts. All in one piece, as
 * LiveKit for iOS reads only the last of a message that comes in several.
 */
const otherwise = (published, numbers) =>
  field(
    TRACK_PUBLISHED,
    Buffer.concat([
      field(1, fields(published).get(1) ?? ''),
      field(2, Buffer.concat([fields(published).get(2) ?? Buffer.alloc(0), Buffer.from(numbers)])),
    ])
  );
/** Its `encryption` (16) is NONE. */
export const unencrypted = (published) => otherwise(published, [0x80, 1, 0]);
/** Its `type` (2) is VIDEO and its `source` (9) SCREEN_SHARE; unencrypted too. */
export const disguisedAsScreen = (published) => otherwise(published, [0x10, 1, 0x48, 3, 0x80, 1, 0]);
export const moved = (named = true) => field(ROOM_MOVED, named ? field(1, field(2, 'elsewhere')) : '');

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
  let ignored = 0;
  let ignoring = Infinity;
  let opened = 0;
  let waits = 0;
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
    let tracks = 0;
    opened += 1;
    const nth = opened;
    const resumes = /[?&]reconnect=(1|true)/.test(request.url ?? '');
    const hears = asked((whole, data) => {
      const said = data && fields(data);
      if (said?.has(ADD_TRACK)) tracks += 1;
      if (said?.has(OFFER) && ignored > 0 && nth <= ignoring && (resumes || tracks >= ignored)) return;
      const passes = () => target.writable && target.write(whole);
      // What belongs to an offer may come before it: LiveKit's server keeps that for it.
      if (said?.has(OFFER) && waits > 0) later(passes, waits);
      else passes();
    });
    if (first.length > 0) hears(first);
    client.on('data', hears);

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
    /**
     * @param {number} which the how manieth track of a connection is the first whose offer gets no answer, nor does any once it is resumed; 0 for none
     * @param {number} [many] on how many of the connections that come from now on
     */
    ignore: (which, many = Infinity) => {
      ignored = which;
      ignoring = many;
      opened = 0;
    },
    /** @param {number} ms by which each offer comes later from now on */
    late: (ms) => {
      waits = ms;
    },
    /** How many tracks a client published once more by the same connection. */
    republished: () => republished,
  };
};
