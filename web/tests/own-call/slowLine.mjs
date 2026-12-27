// A slow line to LiveKit's server that can be torn, for whoever is led through
// it: what goes over it arrives `ms` later each way, a new connection takes a
// round trip first, and while it is torn there is none. It writes down what
// kinds of messages pass and when, which says from outside what a client waits
// for, whoever wrote it.

import { createServer, connect } from 'node:net';
import { fields, frames } from '../support/signalling.mjs';

// `SignalRequest` and `SignalResponse` of LiveKit's livekit_rtc.proto.
const ASKED = {
  1: 'offer',
  2: 'answer',
  3: 'trickle',
  4: 'add',
  5: 'mute',
  6: 'subscribe',
  8: 'leave',
};
const SAID = {
  1: 'join',
  2: 'answer',
  3: 'offer',
  4: 'trickle',
  6: 'published',
  8: 'leave',
  9: 'mute',
  19: 'reconnect',
};

/** What a client sends, frame by frame as it came, and the message in each, which is masked (RFC 6455). */
const asked = (each) => {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (;;) {
      if (rest.length < 6) return;
      const short = rest[1] & 127;
      const head = { 126: 4, 127: 10 }[short] ?? 2;
      if (rest.length < head + 4) return;
      let size = short;
      if (short === 126) size = rest.readUInt16BE(2);
      if (short === 127) size = Number(rest.readBigUInt64BE(2));
      const from = head + 4;
      if (rest.length < from + size) return;
      const mask = rest.subarray(head, from);
      each(
        rest.subarray(0, from + size),
        rest[0] === 0x82
          ? Buffer.from(rest.subarray(from, from + size).map((byte, at) => byte ^ mask[at % 4]))
          : undefined
      );
      rest = rest.subarray(from + size);
    }
  };
};

/**
 * Listens at `port` for what is meant for LiveKit's server at `to`.
 *
 * @param {{ port: number, to: number, ms: number }} given
 */
export const slowLine = async ({ port, to, ms }) => {
  const open = new Set();
  /** What passed, as it was sent: `{ at, line, what }`, `line` being the how manieth connection. */
  const seen = [];
  let torn = false;
  let deaf = false;
  let slow = ms;
  let count = 0;
  const server = createServer((client) => {
    client.on('error', () => {});
    if (torn) {
      client.destroy();
      return;
    }
    count += 1;
    const line = count;
    const note = (what) => seen.push({ at: Date.now(), line, what });
    const beyond = connect(to, '127.0.0.1');
    let alive = true;
    let dead = false;
    const end = () => {
      if (!alive) return;
      alive = false;
      note('gone');
      open.delete(end);
      client.destroy();
      beyond.destroy();
    };
    end.die = () => {
      dead = true;
    };
    open.add(end);
    const passes = (into, late) => (bytes) => {
      setTimeout(() => alive && !dead && into.writable && into.write(bytes), late());
    };
    const since = Date.now();
    // The first of it waits for the round trip in which a connection is made.
    const there = passes(beyond, () => Math.max(slow, since + 3 * slow - Date.now()));
    const back = passes(client, () => slow);
    /** Of a `MuteTrackRequest`: which track, by the start of its name, and whether it is muted. */
    const told = (name, message) => {
      const mute = name === 'mute' && [5, 9].map((one) => fields(message).get(one)).find(Boolean);
      if (!mute) return '';
      return ` ${fields(mute).get(1)?.toString().slice(0, 6)} ${fields(mute, 0).get(2) ? 'on' : 'off'}`;
    };
    const kinds = (names, side) => (message) => {
      [0, 2].forEach((kind) => {
        [...fields(message, kind).keys()].forEach((one) => {
          if (names[one]) note(`${side} ${names[one]}${told(names[one], message)}`);
        });
      });
    };
    const reads = asked((bytes, message) => {
      if (message) kinds(ASKED, '>')(message);
      if (!(deaf && message && fields(message).has(5))) there(bytes);
    });
    const hears = frames((_, message) => message && kinds(SAID, '<')(message));
    /** The head of a request or an answer, and then what comes after it. */
    const after = (headed, then) => {
      let head = Buffer.alloc(0);
      return (chunk) => {
        if (!head) {
          then(chunk);
          return;
        }
        head = Buffer.concat([head, chunk]);
        const at = head.indexOf('\r\n\r\n');
        if (at < 0) return;
        const [text, rest] = [head.toString('latin1', 0, at + 4), head.subarray(at + 4)];
        head = undefined;
        headed(text);
        if (rest.length) then(rest);
      };
    };
    let websocket = false;
    client.on(
      'data',
      after(
        (text) => {
          websocket = /^upgrade: *websocket/im.test(text);
          if (websocket) note(/[?&]reconnect=(1|true)/.test(text) ? 'resumes' : 'joins');
          // Compressed messages could not be read.
          there(Buffer.from(text.replace(/^sec-websocket-extensions:.*\r\n/gim, ''), 'latin1'));
        },
        (bytes) => {
          if (websocket) reads(bytes);
          else there(bytes);
        }
      )
    );
    beyond.on(
      'data',
      after(
        (text) => {
          if (websocket) note(text.slice(9, 12));
          back(Buffer.from(text, 'latin1'));
        },
        (bytes) => {
          if (websocket) hears(bytes);
          back(bytes);
        }
      )
    );
    beyond.on('error', end).on('close', () => setTimeout(end, slow));
    client.on('close', end);
  });
  await new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  return {
    seen,
    /** Tears all there is, and lets nothing new through until it is mended. */
    tear: (on) => {
      torn = on;
      if (on) [...open].forEach((end) => end());
      return Date.now();
    },
    /** Nothing arrives any more over what is open now, and nobody is told; a new one works. */
    die: () => {
      open.forEach((end) => end.die());
      return Date.now();
    },
    /** Has the server hear nothing of what is muted or not. */
    deafen: (on) => {
      deaf = on;
    },
    slow: (late) => {
      slow = late;
    },
    close: () => {
      [...open].forEach((end) => end());
      server.close();
    },
  };
};
