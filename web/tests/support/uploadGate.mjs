// A proxy in front of the test homeserver that can hold or refuse file
// uploads. Playwright's routing does not see what the backend's shared
// workers fetch, so the suites that need an upload to stay under way sign in
// through this instead.

import http from 'node:http';

/**
 * Starts the gate in front of `upstream`, on a free port of the loopback
 * address. It serves no well-known file, so that accounts signed in through
 * it stay on it.
 *
 * `gate.mode` decides what happens to the next uploads: `'pass'` (the
 * default), `'hold'` (they wait until the mode changes to `'pass'`, or are
 * dropped by `gate.drop()`), `'slow'` (they are read at `gate.rate` bytes a
 * second, then passed), `'stand-in'` (they are read and answered with an
 * address of their own, for files larger than the homeserver takes), or a
 * status code to answer them with.
 *
 * `gate.aborted` counts the uploads whose client gave up on them: it closed
 * the connection before an answer, while the gate itself had not cut it.
 *
 * With `gate.refuseTokens` set, every other request that carries an access
 * token, and every renewal, is answered 401 M_UNKNOWN_TOKEN, as by a
 * homeserver that refuses the session for a while; uploads are left to
 * `gate.mode`.
 *
 * With `uploadLimit`, the gate tells clients that the homeserver takes files
 * up to that many bytes, for files larger than the test homeservers take
 * (which the gate then answers in their place: `'stand-in'`).
 *
 * @param {string} upstream
 * @param {{ uploadLimit?: number }} [options]
 */
export const uploadGate = async (upstream, { uploadLimit } = {}) => {
  const held = [];
  const gate = {
    url: '',
    mode: /** @type {string | number} */ ('pass'),
    /** How many uploads reached the gate. */
    seen: 0,
    /** How many uploads it let through to the homeserver. */
    passed: 0,
    /** How many uploads their client abandoned. */
    aborted: 0,
    /** How many uploads it answered in the homeserver's place. */
    standIns: 0,
    /** Whether the session's requests are refused (see above). */
    refuseTokens: false,
    /** Bytes a second of an upload in `'slow'` mode. */
    rate: 1024 * 1024,
    /**
     * Lets every held upload through and passes the next ones; with
     * `'stand-in'`, answers them in the homeserver's place.
     */
    release(how = 'pass') {
      gate.mode = 'pass';
      held.splice(0).forEach((held_) => (how === 'stand-in' ? held_.standIn() : held_.forward()));
    },
    /**
     * Reads and throws away the bodies of every held upload, without an
     * answer. A browser that gave an upload up closes its connection only
     * once what it had already sent is read.
     */
    drain() {
      held.splice(0).forEach((held_) => held_.drain());
    },
    /**
     * Each upload the gate saw: its length, how much of it was read (of a
     * drained one), and whether its client abandoned it.
     */
    uploads: [],
    /** Cuts the connections of every held upload. */
    drop() {
      held.splice(0).forEach((held_) => held_.cut());
    },
    /** The requests not answered yet, with when each came. */
    open: new Set(),
    /** How many uploads are being held now. */
    get holding() {
      return held.filter((held_) => !held_.outgoing.destroyed).length;
    },
  };

  const server = http.createServer((incoming, outgoing) => {
    const target = new URL(incoming.url, upstream);
    const asked = { at: Date.now(), what: `${incoming.method} ${target.pathname}` };
    gate.open.add(asked);
    outgoing.on('close', () => gate.open.delete(asked));
    if (target.pathname.startsWith('/.well-known/')) {
      outgoing.writeHead(404, { 'access-control-allow-origin': '*' });
      outgoing.end();
      return;
    }
    const forward = () => {
      if (outgoing.destroyed) return;
      const request = http.request(
        target,
        { method: incoming.method, headers: { ...incoming.headers, host: target.host } },
        (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        }
      );
      request.on('error', () => outgoing.destroy());
      // A request the client gave up (a browser's long poll whose slot went
      // to another account) ends at the homeserver too: left open, the sync
      // gate behind this one kept it on its way, with its old position.
      outgoing.on('close', () => {
        if (!outgoing.writableFinished) request.destroy();
      });
      incoming.pipe(request);
    };
    if (
      uploadLimit &&
      incoming.method === 'GET' &&
      /\/media\/(v3\/)?config$/.test(target.pathname)
    ) {
      outgoing.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      outgoing.end(JSON.stringify({ 'm.upload.size': uploadLimit }));
      return;
    }
    const upload = incoming.method === 'POST' && /\/media\/.*\/upload/.test(target.pathname);
    if (
      !upload &&
      gate.refuseTokens &&
      incoming.method !== 'OPTIONS' &&
      (incoming.headers.authorization?.startsWith('Bearer ') ||
        /\/_matrix\/client\/[^/]+\/refresh$/.test(target.pathname))
    ) {
      incoming.resume();
      outgoing.writeHead(401, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      outgoing.end(
        JSON.stringify({ errcode: 'M_UNKNOWN_TOKEN', error: 'refused by the test gate' })
      );
      return;
    }
    if (!upload) {
      forward();
      return;
    }
    // Takes the whole upload and gives it an address nothing serves.
    const standIn = () => {
      if (outgoing.destroyed) return;
      incoming.on('end', () => {
        if (outgoing.destroyed) return;
        gate.standIns += 1;
        outgoing.writeHead(200, {
          'content-type': 'application/json',
          'access-control-allow-origin': '*',
        });
        outgoing.end(
          JSON.stringify({ content_uri: `mxc://gate.invalid/stand-in-${gate.standIns}` })
        );
      });
      incoming.resume();
    };
    gate.seen += 1;
    // The client closing the connection before the answer, not the gate.
    let cut = false;
    const record = {
      length: Number(incoming.headers['content-length']),
      received: 0,
      abandoned: false,
    };
    gate.uploads.push(record);
    const entry = {
      outgoing,
      standIn,
      drain: () => {
        incoming.on('data', (chunk) => {
          record.received += chunk.length;
        });
        incoming.resume();
      },
      cut: () => {
        cut = true;
        outgoing.destroy();
      },
    };
    outgoing.on('close', () => {
      if (!cut && !outgoing.writableFinished) {
        gate.aborted += 1;
        record.abandoned = true;
      }
    });
    if (gate.mode === 'hold') {
      held.push(
        Object.assign(entry, {
          forward: () => {
            gate.passed += 1;
            forward();
          },
        })
      );
      return;
    }
    if (gate.mode === 'stand-in') {
      standIn();
      return;
    }
    if (gate.mode === 'slow') {
      // Reads the body at the rate, then sends it on as one.
      const chunks = [];
      let budget = gate.rate / 10;
      const tick = setInterval(() => {
        budget = gate.rate / 10;
        incoming.resume();
      }, 100);
      incoming.on('data', (chunk) => {
        chunks.push(chunk);
        budget -= chunk.length;
        if (budget <= 0) incoming.pause();
      });
      incoming.on('end', () => {
        clearInterval(tick);
        if (outgoing.destroyed) return;
        gate.passed += 1;
        const body = Buffer.concat(chunks);
        const headers = { ...incoming.headers, host: target.host, 'content-length': body.length };
        delete headers['transfer-encoding'];
        const request = http.request(target, { method: incoming.method, headers }, (response) => {
          outgoing.writeHead(response.statusCode, response.headers);
          response.pipe(outgoing);
        });
        request.on('error', () => outgoing.destroy());
        request.end(body);
      });
      incoming.on('close', () => clearInterval(tick));
      return;
    }
    if (typeof gate.mode === 'number') {
      incoming.resume();
      outgoing.writeHead(gate.mode, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      const errcode = gate.mode === 413 ? 'M_TOO_LARGE' : 'M_UNKNOWN';
      outgoing.end(JSON.stringify({ errcode, error: 'refused by the test gate' }));
      return;
    }
    gate.passed += 1;
    forward();
  });
  await /** @type {Promise<void>} */ (
    new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    })
  );
  gate.url = `http://127.0.0.1:${
    /** @type {import('node:net').AddressInfo} */ (server.address()).port
  }`;
  gate.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return gate;
};
